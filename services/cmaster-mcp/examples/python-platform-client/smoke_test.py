"""对开发模式的 CMASTER MCP 服务跑一遍参考客户端（test/python-client.test.ts 调用；也可以手工运行）。

浏览器部分用 httpx 自动完成：开发模式的模拟登录（代替认证服务）与授权确认页。生产环境由真人在浏览器里完成。

    python smoke_test.py <mcp_url> <client_id> <client_secret> <redirect_uri> <user_id> [--expect-step-up]

输出一行 JSON：每一步的结果。
"""

from __future__ import annotations

import asyncio
import json
import re
import sys
import time
from urllib.parse import parse_qs, urljoin, urlparse

import httpx
from mcp.shared.auth import OAuthToken

from cmaster_platform_client import AuthorizationFailed, CmasterPlatformClient, MemoryTokenBackend, StoredToken


async def approve_in_dev_mode(url: str, user_id: str, redirect_uri: str) -> dict[str, str]:
    """模拟用户在浏览器里：模拟登录 → 确认页勾选全部范围 → 跳回平台回调地址。"""
    origin = "{0.scheme}://{0.netloc}".format(urlparse(url))
    async with httpx.AsyncClient(follow_redirects=False, timeout=10) as b:

        async def go(target: str, method: str = "GET", data: dict | None = None) -> httpx.Response:
            nxt = target
            m, d = method, data
            for _ in range(20):
                headers = {"origin": origin} if m == "POST" else {}
                r = await b.request(m, nxt, data=d, headers=headers)
                loc = r.headers.get("location")
                if r.is_redirect and loc:
                    nxt = urljoin(str(r.url), loc)
                    if nxt.startswith(redirect_uri):
                        return r
                    m, d = "GET", None
                    continue
                return r
            raise RuntimeError("重定向太多")

        r = await go(url)
        if "/dev/mcp-handoff" in str(r.url):
            q = parse_qs(urlparse(str(r.url)).query)
            interaction_id, callback = q["interaction_id"][0], q["callback"][0]
            auto = await go(f"{origin}/dev/mcp-handoff", "POST", {"interaction_id": interaction_id, "callback": callback, "user_id": user_id, "user_name": user_id})
            code = re.search(r'name="code" value="([^"]+)"', auto.text).group(1)  # type: ignore[union-attr]
            r = await go(f"{origin}/consent/handoff", "POST", {"code": code, "interaction_id": interaction_id})
        if not r.is_redirect:
            action = re.search(r'action="(/consent/[^"]+/confirm)"', r.text)
            if not action:
                raise RuntimeError(f"没有到达确认页：{r.status_code}")
            scopes = re.findall(r'name="scope" value="([^"]+)"', r.text)
            r = await go(origin + action.group(1), "POST", {"scope": scopes})
        loc = urljoin(str(r.url), r.headers["location"])
        return {k: v[0] for k, v in parse_qs(urlparse(loc).query).items()}


async def main() -> None:
    mcp_url, client_id, client_secret, redirect_uri, user_id = sys.argv[1:6]
    expect_step_up = "--expect-step-up" in sys.argv
    backend = MemoryTokenBackend()
    authorize_scopes: list[str] = []
    client: CmasterPlatformClient

    async def on_authorize(user_key: str, url: str) -> None:
        authorize_scopes.append(parse_qs(urlparse(url).query).get("scope", [""])[0])
        query = await approve_in_dev_mode(url, user_id, redirect_uri)
        await client.handle_callback(query)

    client = CmasterPlatformClient(
        mcp_url=mcp_url,
        client_id=client_id,
        client_secret=client_secret,
        redirect_uri=redirect_uri,
        backend=backend,
        on_authorize=on_authorize,
        client_name="python-reference",
    )
    out: dict = {}

    async with client.session(user_id) as s:
        out["protocol"] = s._server_capabilities is not None  # noqa: SLF001  握手完成
        tools = await s.list_tools()
        out["tools"] = sorted(t.name for t in tools.tools)
        search = await s.call_tool("search_capabilities", {})
        out["search_ok"] = not search.isError
        plan = await s.call_tool("plan_capability_run", {"capabilityId": "app-ops.restart-service", "params": {"appId": "order-service", "env": "TEST"}})
        out["plan_status"] = (plan.structuredContent or {}).get("status")
    out["authorize_scopes"] = authorize_scopes
    out["step_up"] = expect_step_up and len(authorize_scopes) == 2

    # 访问令牌已过期（平台隔一段时间再用）：应先用刷新令牌续上，不打扰用户
    stored = backend.tokens[user_id]
    tok = stored.token
    backend.tokens[user_id] = StoredToken(
        token=OAuthToken(access_token="expired.invalid.token", token_type="Bearer", refresh_token=tok.refresh_token, scope=tok.scope, expires_in=300),
        expires_at=time.time() - 1,
    )
    before = len(authorize_scopes)
    async with client.session(user_id) as s:
        out["after_refresh_ok"] = not (await s.call_tool("search_capabilities", {})).isError
    out["refresh_without_reauthorize"] = len(authorize_scopes) == before

    # iss 不对的回调被拒绝
    try:
        await client.handle_callback({"state": "unknown", "code": "x", "iss": "https://evil.example"})
        out["bad_state_rejected"] = False
    except AuthorizationFailed:
        out["bad_state_rejected"] = True

    await client.revoke(user_id)
    out["revoked"] = user_id not in backend.tokens
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    asyncio.run(main())
