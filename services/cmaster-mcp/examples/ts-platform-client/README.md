# TypeScript 参考客户端（服务端智能体平台）

`cmasterPlatformClient.ts`，基于 `@modelcontextprotocol/sdk` **1.32.2**（首批服务端平台使用的版本）。测试：`test/examples.test.ts`（对真实的授权服务器与 `/mcp`）。

## 前提

CMASTER 管理员为平台预注册一个机密客户端（`kind: confidential`，见服务 README「内部接口」），得到 `client_id`、`client_secret`（只显示一次，90 天过期；管理员轮换后旧密钥默认再有效 7 天，请在这期间换上新密钥）。回调地址必须是 HTTPS 且与登记的一致。

## 接入

```ts
import { CmasterPlatformClient, AuthorizationRequiredError } from './cmasterPlatformClient.js';

const cmaster = new CmasterPlatformClient({
  mcpUrl: 'https://cmaster-mcp.example.internal/mcp',
  clientId: process.env.CMASTER_CLIENT_ID!,
  clientSecret: process.env.CMASTER_CLIENT_SECRET!,
  redirectUri: 'https://agent-platform.example.internal/cmaster/callback',
  store: myEncryptedTokenStore, // 实现 TokenStore：按用户保存令牌、按 state 保存待完成的授权
});

// 代表某个用户调用
try {
  const client = await cmaster.connect(userId);
  const result = await client.callTool({ name: 'search_capabilities', arguments: { query: '重启' } });
  await client.close();
} catch (err) {
  if (err instanceof AuthorizationRequiredError) {
    // 把 err.authorizationUrl 发给用户（例如对话里的「授权 CMASTER」按钮）
  }
}

// 平台的回调路由：GET /cmaster/callback?code=…&state=…&iss=…
app.get('/cmaster/callback', async (req, res) => {
  const { userKey } = await cmaster.completeAuthorization(req.query);
  res.send('已授权，可以回到对话继续。');
});

// 用户解除绑定
await cmaster.revoke(userId);
```

## 要点

- **授权范围**：第一次授权申请「只读 + 运行」（CMASTER 公布的 `scopes_supported`）。用户可以在确认页去掉「运行」。TS SDK 1.32.2 拿着刷新令牌时不会因 403 重新授权，需要「运行」时让用户在 CMASTER 授权管理里撤销后重新授权。
- **iss 校验**：`completeAuthorization` 校验授权响应的 `iss`（RFC 9207），防止把别的授权服务器的授权码交给 CMASTER。
- **state**：一次性，10 分钟有效，绑定发起授权的用户。
- **刷新**：访问令牌 5 分钟；SDK 收到 401 时自动用刷新令牌续上并保存新的刷新令牌（每次刷新都换新，旧的不能再用）。刷新令牌 30 天绝对期限、7 天不用失效，到期后 `connect` 抛 `AuthorizationRequiredError`。
- **令牌保存**：访问令牌与刷新令牌都是凭据，加密保存，不写日志。
- **团队数字人**：同样的接法；预注册时标记为共享客户端，由负责人走一次授权（设计 4.7）。平台自报的群内请求人放在 `tools/call` 的 `_meta`：`{ "cmaster/requester": "…", "cmaster/conversationId": "…" }`，只用于审计与展示。
