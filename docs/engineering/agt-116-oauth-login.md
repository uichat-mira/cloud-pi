# AGT-116 Mira ID OAuth 登录（授权码 + PKCE S256）

> 状态：本地实现与离线测试已通过。真实 Mira ID 授权页、真实 token 兑换与公网部署后的浏览器证据需在节点执行；本文件不宣称已完成线上联调。

## 1. 公开端点

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/oauth/start` | 无 | 生成一次性 state 与 PKCE verifier，302 到 Mira ID authorize URL |
| `GET` | `/oauth/callback` | 无 | 校验 state，兑换 `mas_v1` 凭据，建立本地会话并下发 cookie |
| `GET` | `/oauth/session` | 本地会话 cookie | 返回 `{subject, appId, expiresAt}`，不含 token |
| `POST` | `/oauth/logout` | 本地会话 cookie | 撤销本地会话并尽力调用 Mira ID 登出 |

四条路径由 `src/api/owner-gateway.mjs` 的 `authorizedPath()` 白名单转发到 loopback agent API；与 AGT-108/AGT-109 的公开面共用同一套机制，且不会开放 `/v1/*` 管理面。OAuth 流量不要求 Bearer，使用独立的每 IP / 全局限流预算。

## 2. 流程与校验

1. `/oauth/start` 生成 32 字节随机 `state` 与 `code_verifier`；challenge 为 `base64url(sha256(verifier))`。authorize 参数固定包含 `response_type=code`、`client_id=cloud-pi-6260381`、已登记的 `redirect_uri`、`state`、`code_challenge`、`code_challenge_method=S256`。
2. 回调先按 state 索引并以原子 `rename` 消费待处理记录。state 不存在、重复、超过 10 分钟或记录字段不一致时返回 `400`，不发起 token 请求。
3. token 请求只发送 `grant_type=authorization_code`、`client_id`、`redirect_uri`、`code`、`code_verifier` 五个 `application/x-www-form-urlencoded` 字段；不发送 `client_secret`、`installation_id`、`platform` 或额外字段。
4. 兑换响应必须同时满足：`token_type=Bearer`、`access_token` 以 `mas_v1.` 开头、`issuer=mira:cloud-auth`、`audience=cloud-pi-6260381`、`appId` 等于实例身份、`subject` 非空、`expires_in` 为 1..3600 秒且 `expiresAt` 未过期。随后用该凭据调用 `GET /v1/oauth/application-session` 复核同一身份和有效期。
5. 成功后才创建本地会话；cookie 为 `HttpOnly; Secure; SameSite=Lax; Path=/`，值是随机会话 id，不是 token。本地会话有效期取 token `expiresAt` 与 `expires_in` 中更短者。

## 2.1 网关公开边界的重定向与会话保护

- 网关只转发两类 redirect 目标：回调成功后的固定 `/`，以及精确匹配 `portalOrigin + /v1/oauth/authorize` 且六个 authorize 参数完整、`client_id`/`redirect_uri`/`code_challenge_method`/state/challenge 全部通过校验的 URL。其他外部域、协议相对地址（`//`）、`javascript:`、编码路径、未知子路径或额外参数一律不进入 `Location`，而是回落到 `/` 并附带 `x-oauth-redirect-rejected: 1` 诊断头。
- 回调请求不接收调用方的会话 cookie；登录成功后由 OAuth 服务用 `node:crypto` 生成全新的 43 字符 base64url 会话 id。网关仅按固定形状重建 `Set-Cookie`，不会原样转发任何上游或调用方提供的会话值。

## 3. 状态存储、TTL 与并发

存储位于 `CLOUD_AGENT_STATE_DIR/oauth/`（目录 `0700`，文件 `0600`）：

- `pending-<state>.json`：`{state, verifier, redirectUri, createdAt}`，TTL 10 分钟；回调消费时原子改名后再删除，因此同一 state 并发回调至多一个成功。
- `session-<id>.json`：`{subject, appId, issuer, audience, expiresAt, accessToken, sessionId, createdAt}`，有效期不超过 token 剩余有效期。
- `/oauth/start` 会清理过期 pending 与会话；`/oauth/session` 读取时发现过期也会删除。

两个登录请求分别使用独立的随机 state 与会话文件。同一实例进程按会话串行更新或删除本地文件。远端确认期间不占本地锁，确认返回后重新核对会话是否仍存在、是否到期。失败不续期，迟到的结果不能恢复已退出的会话。有效期取兑换结果和历次远端确认期限中的最早值。

## 4. 登出

`POST /oauth/logout` 先删除本地会话，再调用 Mira ID 的 `POST /v1/oauth/application-session/logout`。仅撤销本应用会话。

| 结果 | 浏览器处理 |
| --- | --- |
| 204 | 会话已退出或已不存在，清除两枚 Cookie |
| 200 且 `remoteRevoked` 为 false | 清除两枚 Cookie，提示本地已退出，远端撤销未确认 |
| 503 | 本地退出未确认，保留重试所需的 Cookie |
| 网络中断或其他异常响应 | 隐藏工作区，提示重试，不声称已退出 |

## 5. 配置与边界

- client id 来自 AGT-108 manifest 的 `oauth.clientId`，回调来自同一 manifest 的 `redirectUris`，不维护第二份手写值。
- Mira ID HTTP origin 默认 `https://cloud-auth.tomzlab.cn`；测试通过注入 `oauthFetch` 断言完整请求，不需要真实网络。
- 不实现 `client_secret`、OIDC ID token、MCP 凭据校验改动、多实例登录合并或服务取票。
- 会话 cookie 只建立本地业务登录，不替代 Cloud Session；`mas_v1` 凭据不被用于 `/v1/*` 管理面。

## 6. 验证

```bash
npm test
node --test tests/agt-116-oauth-login.test.mjs
```

`tests/agt-116-oauth-login.test.mjs` 覆盖：start 参数与 S256、state 不存在/过期/重复使用且零 token 调用、五字段兑换体、issuer/audience/appId/过期负例、cookie 属性、服务端会话 TTL、响应/日志不含 token、登出撤销与清理、gateway 公开转发及 `/v1` 鉴权不退化、OAuth 独立限流，以及 redirect/cookie 负例（外部域、`//evil.com`、`javascript:`、`%2f%2f`、非白名单子路径、调用方提供的 session id）。

真实 Mira ID 授权、兑换和登出应单独记录版本与脱敏结果。参见 [#72](https://github.com/uichat-mira/cloud-pi/issues/72) 与关联 PR。
