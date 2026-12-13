# Python 参考客户端（服务端智能体平台）

`cmaster_platform_client.py`，基于 **`mcp==1.26.0`**（首批服务端平台使用的版本，`requirements.txt`）。测试：`test/python-client.test.ts` 调用 `smoke_test.py`，对真实的授权服务器与 `/mcp` 跑完整流程（需要 `PY_MCP_PATH` 指向装了 `mcp==1.26.0` 的目录，CI 里有单独的任务）。

## 接入

```python
from cmaster_platform_client import CmasterPlatformClient

async def send_authorize_link(user_key: str, url: str) -> None:
    ...  # 把授权地址发给用户，例如对话里的「授权 CMASTER」按钮

cmaster = CmasterPlatformClient(
    mcp_url="https://cmaster-mcp.example.internal/mcp",
    client_id=os.environ["CMASTER_CLIENT_ID"],
    client_secret=os.environ["CMASTER_CLIENT_SECRET"],
    redirect_uri="https://agent-platform.example.internal/cmaster/callback",
    backend=my_encrypted_backend,  # 实现 TokenBackend：按用户保存 StoredToken（令牌 + 绝对过期时间）
    on_authorize=send_authorize_link,
)

async with cmaster.session(user_id) as s:
    result = await s.call_tool("search_capabilities", {"query": "重启"})

# 平台的回调路由：GET /cmaster/callback?code=…&state=…&iss=…
@app.get("/cmaster/callback")
async def callback(request):
    await cmaster.handle_callback(dict(request.query_params))
    return "已授权，可以回到对话继续。"
```

需要授权时，`session()` 调用 `on_authorize` 并等待回调（默认最多 10 分钟）。回调与会话要在同一个进程里；多进程部署时把 `_pending` 换成跨进程的通知（例如 Redis），或者让会话在收到回调的那个进程里重试。

## 与 SDK 默认行为的差别（mcp 1.26.0）

参考客户端补上了 SDK 的两处问题，否则平台每次新开会话都会把用户再带去授权：

1. SDK 从存储读出令牌时不恢复过期时间，真过期后收到 401 时不先刷新、而是重新授权。参考客户端把令牌的绝对过期时间一起保存（`StoredToken.expires_at`），过期前 30 秒用刷新令牌续上。
2. 新建的 provider 在收到 401 之前不知道授权服务器的地址，刷新令牌会发到 `{origin}/token`（CMASTER 是 `/oauth/token`）。参考客户端初始化时先取元数据。

这两处依赖 SDK 的内部方法（`_initialize`），升级 SDK 时以测试结果为准。

## 其他要点

- **按需升级**：Python SDK 收到 403 `insufficient_scope` 会重新授权申请更大的范围（TS SDK 1.32.2 不会）。
- **iss 校验**：`handle_callback` 校验授权响应的 `iss`（RFC 9207）。
- **令牌保存**：加密保存，不写日志。
