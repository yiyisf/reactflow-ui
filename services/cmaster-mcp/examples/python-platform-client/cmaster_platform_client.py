"""CMASTER MCP 参考客户端（Python，mcp==1.26.0）—— 给服务端智能体平台用。

场景（设计 4.4、4.5）：平台在 CMASTER 预注册为机密客户端（client_secret_basic），每个用户第一次使用时
被带到 CMASTER 授权确认页，之后平台用刷新令牌代表这个用户调用 MCP。

覆盖：授权码 + PKCE（S256）+ resource（SDK 自动带）、client_secret_basic、授权响应的 iss 校验（RFC 9207）、
按用户保存令牌、刷新（SDK 自动）、403 insufficient_scope 时按需升级（SDK 自动重新授权）、撤销（RFC 7009）。

平台需要提供：
- TokenBackend：按用户保存令牌（落到平台自己的数据库，令牌要加密保存）；
- on_authorize(user_key, url)：把授权地址交给用户（例如在对话里发一个「授权 CMASTER」按钮）；
- 回调路由：收到 code、state、iss 后调用 handle_callback(...)。

用法见同目录 README.md。
"""

from __future__ import annotations

import asyncio
import base64
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Protocol
from urllib.parse import parse_qs, quote, urlparse

import httpx
from mcp import ClientSession
from mcp.client.auth import OAuthClientProvider, TokenStorage
from mcp.client.streamable_http import streamable_http_client
from mcp.shared.auth import OAuthClientInformationFull, OAuthClientMetadata, OAuthMetadata, OAuthToken, ProtectedResourceMetadata

PENDING_TTL_SECONDS = 600


@dataclass
class StoredToken:
    token: OAuthToken
    #: 访问令牌的绝对过期时间（epoch 秒）。必须和令牌一起保存，见 _Provider 的说明
    expires_at: float | None


class TokenBackend(Protocol):
    """平台实现：按用户保存令牌。令牌是凭据，存储时要加密。"""

    async def get(self, user_key: str) -> StoredToken | None: ...

    async def set(self, user_key: str, stored: StoredToken) -> None: ...

    async def delete(self, user_key: str) -> None: ...


class MemoryTokenBackend:
    """内存实现，只用于示例与测试。"""

    def __init__(self) -> None:
        self.tokens: dict[str, StoredToken] = {}

    async def get(self, user_key: str) -> StoredToken | None:
        return self.tokens.get(user_key)

    async def set(self, user_key: str, stored: StoredToken) -> None:
        self.tokens[user_key] = stored

    async def delete(self, user_key: str) -> None:
        self.tokens.pop(user_key, None)


class _UserStorage(TokenStorage):
    """把 SDK 的 TokenStorage 接到某个用户；客户端信息是预注册的，不走 DCR。"""

    def __init__(self, backend: TokenBackend, user_key: str, client_info: OAuthClientInformationFull) -> None:
        self._backend = backend
        self._user_key = user_key
        self._client_info = client_info

    async def get_tokens(self) -> OAuthToken | None:
        stored = await self._backend.get(self._user_key)
        return stored.token if stored else None

    async def set_tokens(self, tokens: OAuthToken) -> None:
        # SDK 收到令牌响应后立即调用，此刻换算的绝对过期时间是准确的
        expires_at = time.time() + tokens.expires_in if tokens.expires_in else None
        await self._backend.set(self._user_key, StoredToken(token=tokens, expires_at=expires_at))

    async def get_expires_at(self) -> float | None:
        stored = await self._backend.get(self._user_key)
        return stored.expires_at if stored else None

    async def get_client_info(self) -> OAuthClientInformationFull | None:
        return self._client_info

    async def set_client_info(self, client_info: OAuthClientInformationFull) -> None:
        # 预注册客户端不接受注册结果覆盖
        return None


class _Provider(OAuthClientProvider):
    """补上 mcp 1.26.0 的两处问题，让平台每次新开会话都能静默刷新，而不是把用户再带去授权：

    1. 从存储读出令牌时不恢复过期时间，令牌总被当作有效；真过期后收到 401 时 SDK 不先刷新，而是重新授权。
       CMASTER 的访问令牌只有 5 分钟，平台每次新开会话都会碰到。这里把保存的过期时间还给 SDK（提前 30 秒）。
    2. 新建的 provider 只在收到 401 后才发现授权服务器元数据；在那之前刷新令牌会发到 `{origin}/token`，
       而 CMASTER 的令牌端点是 `/oauth/token`。这里在初始化时就把受保护资源元数据与授权服务器元数据交给 SDK。

    依赖 SDK 的内部方法 _initialize 与 context 字段（1.26.0）；升级 SDK 时由 test/python-client.test.ts 检查。"""

    def __init__(self, *args, user_storage: "_UserStorage", metadata: Callable[[], Awaitable[tuple[ProtectedResourceMetadata, OAuthMetadata]]], **kwargs) -> None:
        super().__init__(*args, storage=user_storage, **kwargs)
        self._user_storage = user_storage
        self._metadata = metadata

    async def _initialize(self) -> None:
        await super()._initialize()
        prm, asm = await self._metadata()
        self.context.protected_resource_metadata = prm
        self.context.oauth_metadata = asm
        self.context.auth_server_url = str(prm.authorization_servers[0])
        expires_at = await self._user_storage.get_expires_at()
        self.context.token_expiry_time = expires_at - 30 if expires_at else None


@dataclass
class _Pending:
    user_key: str
    future: asyncio.Future[tuple[str, str | None]]
    expires_at: float = field(default_factory=lambda: time.time() + PENDING_TTL_SECONDS)


class AuthorizationFailed(Exception):
    """用户拒绝授权、回调参数不对、或等待超时。"""


class CmasterPlatformClient:
    def __init__(
        self,
        *,
        mcp_url: str,
        client_id: str,
        client_secret: str,
        redirect_uri: str,
        backend: TokenBackend,
        on_authorize: Callable[[str, str], Awaitable[None]],
        client_name: str = "agent-platform",
        authorization_timeout: float = PENDING_TTL_SECONDS,
    ) -> None:
        self.mcp_url = mcp_url
        self.client_id = client_id
        self.client_secret = client_secret
        self.redirect_uri = redirect_uri
        self.backend = backend
        self.on_authorize = on_authorize
        self.client_name = client_name
        self.authorization_timeout = authorization_timeout
        self._pending: dict[str, _Pending] = {}
        self._issuer: str | None = None
        self._meta: tuple[ProtectedResourceMetadata, OAuthMetadata] | None = None

    # ------------------------------------------------------------------ 预注册信息

    def _client_info(self) -> OAuthClientInformationFull:
        return OAuthClientInformationFull(
            client_id=self.client_id,
            client_secret=self.client_secret,
            redirect_uris=[self.redirect_uri],  # type: ignore[list-item]
            token_endpoint_auth_method="client_secret_basic",
            grant_types=["authorization_code", "refresh_token"],
            response_types=["code"],
            client_name=self.client_name,
        )

    def _client_metadata(self) -> OAuthClientMetadata:
        return OAuthClientMetadata(
            redirect_uris=[self.redirect_uri],  # type: ignore[list-item]
            token_endpoint_auth_method="client_secret_basic",
            grant_types=["authorization_code", "refresh_token"],
            response_types=["code"],
            client_name=self.client_name,
        )

    async def metadata(self) -> tuple[ProtectedResourceMetadata, OAuthMetadata]:
        """受保护资源元数据（RFC 9728）与授权服务器元数据（RFC 8414），进程内缓存。"""
        if self._meta is None:
            u = urlparse(self.mcp_url)
            async with httpx.AsyncClient(timeout=10) as http:
                res = await http.get(f"{u.scheme}://{u.netloc}/.well-known/oauth-protected-resource{u.path}")
                res.raise_for_status()
                prm = ProtectedResourceMetadata.model_validate(res.json())
                issuer = urlparse(str(prm.authorization_servers[0]))
                res = await http.get(f"{issuer.scheme}://{issuer.netloc}/.well-known/oauth-authorization-server{issuer.path.rstrip('/')}")
                res.raise_for_status()
                asm = OAuthMetadata.model_validate(res.json())
            self._meta = (prm, asm)
        return self._meta

    async def issuer(self) -> str:
        """授权服务器的 issuer（用于校验授权响应的 iss）。"""
        if self._issuer is None:
            _, asm = await self.metadata()
            self._issuer = str(asm.issuer)
        return self._issuer

    # ------------------------------------------------------------------ 平台回调路由调用

    async def handle_callback(self, query: dict[str, str]) -> str:
        """平台回调地址收到的查询参数（code、state、iss 或 error）。返回完成授权的用户。"""
        state = query.get("state") or ""
        pending = self._pending.pop(state, None)
        if pending is None or pending.expires_at < time.time():
            raise AuthorizationFailed("授权请求不存在或已过期，请重新发起")
        if query.get("error"):
            pending.future.set_exception(AuthorizationFailed(f"用户没有授权：{query['error']}"))
            return pending.user_key
        if query.get("iss") != await self.issuer():
            pending.future.set_exception(AuthorizationFailed("授权响应的 iss 不是 CMASTER 授权服务器"))
            return pending.user_key
        code = query.get("code")
        if not code:
            pending.future.set_exception(AuthorizationFailed("回调缺少 code"))
            return pending.user_key
        pending.future.set_result((code, state))
        return pending.user_key

    # ------------------------------------------------------------------ 代表用户调用

    def _provider(self, user_key: str) -> OAuthClientProvider:
        holder: dict[str, asyncio.Future[tuple[str, str | None]]] = {}

        async def redirect_handler(url: str) -> None:
            state = parse_qs(urlparse(url).query).get("state", [""])[0]
            fut: asyncio.Future[tuple[str, str | None]] = asyncio.get_running_loop().create_future()
            self._pending[state] = _Pending(user_key=user_key, future=fut)
            holder["future"] = fut
            await self.on_authorize(user_key, url)

        async def callback_handler() -> tuple[str, str | None]:
            try:
                return await asyncio.wait_for(holder["future"], timeout=self.authorization_timeout)
            except asyncio.TimeoutError as err:
                raise AuthorizationFailed("等待用户授权超时") from err

        return _Provider(
            server_url=self.mcp_url,
            client_metadata=self._client_metadata(),
            user_storage=_UserStorage(self.backend, user_key, self._client_info()),
            metadata=self.metadata,
            redirect_handler=redirect_handler,
            callback_handler=callback_handler,
        )

    @asynccontextmanager
    async def session(self, user_key: str) -> AsyncIterator[ClientSession]:
        """代表用户打开一个 MCP 会话。需要授权时调用 on_authorize，并等待回调（handle_callback）。"""
        async with httpx.AsyncClient(auth=self._provider(user_key), timeout=httpx.Timeout(30, read=300), follow_redirects=False) as http:
            # 服务端是无状态的 2025-11-25 端点，不需要（也不支持）DELETE 结束会话
            async with streamable_http_client(self.mcp_url, http_client=http, terminate_on_close=False) as (read, write, _):
                async with ClientSession(read, write) as s:
                    await s.initialize()
                    yield s

    async def revoke(self, user_key: str) -> None:
        """用户在平台上解除与 CMASTER 的绑定：撤销刷新令牌（整条授权随之失效）并删除本地令牌。"""
        stored = await self.backend.get(user_key)
        token = stored.token if stored else None
        if token and token.refresh_token:
            basic = base64.b64encode(f"{quote(self.client_id, safe='')}:{quote(self.client_secret, safe='')}".encode()).decode()
            async with httpx.AsyncClient(timeout=10) as http:
                _, asm = await self.metadata()
                if not asm.revocation_endpoint:
                    raise RuntimeError("授权服务器没有提供吊销端点")
                res = await http.post(
                    str(asm.revocation_endpoint),
                    data={"token": token.refresh_token, "token_type_hint": "refresh_token"},
                    headers={"authorization": f"Basic {basic}"},
                )
                res.raise_for_status()
        await self.backend.delete(user_key)
