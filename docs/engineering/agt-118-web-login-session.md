# AGT-118 Web 登录闭环：同源会话、CSRF 与两账号隔离

> 状态：本地实现与离线 T2/T3 测试已通过（真实 loopback HTTP、真实文件会话存储、真实
> conversation/memory/ask 模块，Mira ID HTTP 与模型 runtime 为注入替身）。
> 真实 Mira ID 授权页、公网 `pi.6260381.xyz` 浏览器链路与华为 Nginx 部署
> 不在本卡证据内，不得据此声称线上可用。

## 1. 新增的客户端身份

AGT-116 已提供 `/oauth/start`、`/oauth/callback`、`/oauth/session`、`/oauth/logout`。
本卡在同一个应用 OAuth 上增加**同源浏览器会话**：

- 登录成功后服务端保存 `session-<id>.json`（`subject`、`appId`、`accessToken`、
  `expiresAt`、`csrfToken`、`lastSeenAt`），只把随机会话 id 放进
  `cloud_pi_session` Cookie（`HttpOnly; Secure; SameSite=Lax; Path=/`）。
- 另发一个可被同源 JS 读取的 `cloud_pi_csrf` Cookie（`Secure; SameSite=Lax`），
  用于双提交 CSRF；它不是身份凭据。
- `/oauth/session` 重新下发两者并更新 `lastSeenAt`：空闲窗口滑动（30 分钟），
  绝对上限仍是 Mira ID 应用会话令牌的 `expiresAt`（≤3600s）。
- `/oauth/logout` 删除本地会话、清除两个 Cookie，并调用
  `POST /v1/oauth/application-session/logout` 尽力撤销 Cloud Auth 侧应用会话。

## 2. 账号解析与写保护

`src/api/controller.mjs` 对 conversation / memory / 对话 run 的 ask 读取与取消接受：

- `Authorization: Bearer <compact JWS>`：AGT-117 实例短票（原生）；
- `cloud_pi_session` Cookie：同源浏览器会话（Web）。

`accountId` 只来自短票 `sub` 或会话记录的 `subject`；请求体、查询参数和
`x-cloud-account-id` 等头一律忽略。裸 `mcs_v1`、缺失凭据、无效会话均为 `401`。

浏览器写请求（`POST/PATCH/DELETE`，含对话消息、会话、记忆删除和 ask 取消）要求：

1. `Origin` 精确等于 `CLOUD_AGENT_PUBLIC_ORIGIN`；
2. 必须同时携带格式正确的 `cloud_pi_csrf` Cookie 和与其完全一致的 `x-csrf-token` 请求头。

网关 `src/api/owner-gateway.mjs` 在转发前做同样的检查；失败返回 `403`，不调用
loopback API，因而无副作用。`/oauth/logout` 在网关侧同样校验。重试时若已无会话 Cookie，仍检查同源。

## 3. Web 界面

华为站点在 `GET /` 提供构建后的 Web 客户端。会话入口由 `web/src/components/SessionGate.tsx` 管理，回环服务保留 `src/api/web.mjs` 简版登录页。界面支持以下状态。

1. 未登录（提供登录入口）；
2. 授权中（跳转 `/oauth/start` 前）；
3. 授权失败（回调错误码映射为可读文案）；
4. 会话过期重登；
5. 已登录（显示 `subject`）；
6. 登出确认。

确认退出后，Web 客户端先卸载工作区并中止页面订阅和上传。浏览器仅共享一个不含身份信息的待退出标记，其他标签页也会隐藏工作区。网络失败或本地退出未确认时，刷新后仍提示重试。浏览器禁用本地存储时只能保持本页的提示。[登出响应](agt-116-oauth-login.md#4-登出)区分本地失败和远端撤销未确认。

页面不包含 `mas_v1`、会话 id 或 localStorage 凭据；只读取 CSRF Cookie 用于写请求头。
登录失败时回调对浏览器导航 `302` 到 `/?login_error=<受控错误码>`，非浏览器调用保持原
JSON `4xx` 契约；网关只允许白名单错误码进入该重定向。

### 3.1 对外 CSP

网关与静态文件服务共用 `src/api/web-policy.mjs` 中的对外策略
`WEB_CONTENT_SECURITY_POLICY`，响应头一律使用该常量：

```text
default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
```

理由与约束：

- 登录页是单个内联脚本与内联样式，因此 `script-src` / `style-src` 只放开
  `'self'` 与 `'unsafe-inline'`；不加载任何第三方资源。
- 页面通过 `fetch` 调用同源 `/oauth/*`，所以 `connect-src` 只允许 `'self'`。
- `base-uri 'none'` 与 `frame-ancestors 'none'` 防止 base 标签注入与点击劫持。
- 上游（loopback Web 服务）返回的 CSP 字符串**从不**进入对外响应头；网关只使用
  自持常量，不接受拼接、正则放宽或字符串插值。

## 4. 三类客户端身份与边界

| 身份 | 入口 | 账号来源 | 能访问 |
| --- | --- | --- | --- |
| 实例短票（原生） | 网关透传 `Authorization` 到 conversation/memory/ask 读取 | ticket `sub` | conversation / memory / 对话 run |
| 浏览器会话（Web） | 网关透传 Cookie 到 conversation/memory/ask 读取 | 会话 `subject` | conversation / memory / 对话 run |
| loopback 管理面（owner） | 既有 `mcs_v1` Bearer + owner 判定 | Cloud Auth 会话 | `/v1/schedules`、`/v1/runs` 等 owner 面 |

浏览器会话不能提升为 owner；`/v1/status` 等 owner 路由仍要求 Bearer。

## 5. 验证

```bash
npm run test:web
npm test
```

`tests/agt-118-web-login-session.test.mjs` 覆盖：Cookie 属性、滑动续期与令牌到期绝对
上限、无 Bearer 的会话鉴权、未认证/裸会话 `401`、Origin/CSRF 负向无副作用、账号字段
伪造被忽略、两账号会话/消息/记忆隔离、登出清理与远端撤销、登录页不泄漏凭据、回调
失败重定向、上游伪造 CSP 被网关自持常量覆盖，以及网关的页面暴露、Cookie/ticket
透传与 owner 不退化。

运行 `npm --prefix web run build` 后用 `python3 scripts/web/browser-smoke.py` 验证桌面与窄屏的授权取消、退出确认、失败重试、换号和远端撤销提示。该脚本使用模拟账号。公网验收证据单列在 [#77](https://github.com/uichat-mira/cloud-pi/issues/77) 的关联 PR。
