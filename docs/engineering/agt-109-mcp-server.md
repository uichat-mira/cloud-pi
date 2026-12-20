# AGT-109 标准 MCP Server（2026-07-28）

> 状态：**本地实现与离线测试已通过**；尚未在 `https://pi.6260381.xyz/mcp` 做真实公网部署验证。
> 依赖 AGT-108 的公开应用 manifest；两者共享 `src/mcp/declaration.mjs` 的 toolRefs 单一真相源。公开 manifest 的实际公网可用性仍以部署后的证据为准。

## 1. 范围

`POST /mcp` 是一个**适配器**，不是第二个执行内核：

```text
MCP JSON-RPC 2026-07-28
  -> Bearer 认证（Cloud Session 或 Mira ID 实例级服务凭据）
  -> 既有 createAskService()
  -> 既有 ask store / runtime / 配额
```

实现文件：

| 文件 | 职责 |
| --- | --- |
| `src/mcp/server.mjs` | 无状态 JSON-RPC、`server/discover`、`tools/list`、`tools/call` |
| `src/mcp/auth.mjs` | Cloud Session 校验、EdDSA 服务凭据离线验签与 scope/audience 校验 |
| `src/mcp/config.mjs` | 公开 origin、resource、issuer、JWKS、页码/超时 |
| `src/mcp/declaration.mjs` | MCP tool name 与 manifest `capabilities[].toolRefs` 的单一真相源 |
| `src/api/server.mjs` | loopback API 上的 `/mcp` 与受保护资源元数据路由 |
| `src/api/owner-gateway.mjs` | 公网入口转发 `/mcp`，自身不替 MCP 做身份决定 |

## 2. 协议行为

- 只实现 `2026-07-28`：无 `initialize`、无 `Mcp-Session-Id`、无 GET 事件流。
- 每个请求必须携带 `MCP-Protocol-Version`、`Mcp-Method`；`tools/call` 还必须携带与 body 一致的 `Mcp-Name`。
- body `params._meta` 必须包含 `io.modelcontextprotocol/protocolVersion` 与 `clientCapabilities`。
- 版本/头不一致返回 `400` + 标准 JSON-RPC 错误（`-32020`/`-32022`）。
- `server/discover` 返回 `supportedVersions: ["2026-07-28"]`、`capabilities.tools`、`_meta.serverInfo`。
- `tools/list` 使用确定性顺序，支持 `cursor`/`nextCursor`；默认一页返回全部工具。
- 未知 method 返回 HTTP `404` + `-32601`；未知 tool 返回 `-32602`。
- 工具执行失败（模型不可用、超时、配额、跨账号 `runId`）是 `isError: true` 的工具结果，不是 500。
- `GET /mcp` 返回 `405`（本修订没有 GET 流）。

## 3. 工具

| Tool | 入参 | 成功结果 |
| --- | --- | --- |
| `ask` | `{ prompt: string, maxOutputTokens?: 1..4096 }` | `{ runId, answer, finishReason, usage }` |
| `ask_status` | `{ runId }` | `{ runId, status, answer, finishReason, usage }` |

- 账号只来自 Bearer 凭据；`accountId` 不是工具参数，传入会被拒绝。
- `ask` 同步等待既有 run 的终态；超过 `CLOUD_AGENT_MCP_TOOL_TIMEOUT_MS` 时返回带 `runId` 的工具错误，可继续用 `ask_status`。
- 跨账号读取 `runId` 返回 `404` 语义的工具错误，且不泄露答案。

## 4. 鉴权

| 凭据 | 校验 |
| --- | --- |
| `Bearer mcs_v1…` Cloud Session | 调用本机 Cloud Auth `GET /v1/auth/session`，账号取自响应 |
| Mira ID 实例级服务凭据（EdDSA JWS） | 离线 JWKS 验签，并精确校验 `iss`、`aud=resource`、`app_id`、`service_id`、`resource`、`exp`/`nbf`、`scope=ask.read` |

- 无/畸形/过期/错误 audience/错误 app/service/resource → `401` + `WWW-Authenticate`。
- 有效凭据但缺少 `ask.read` 或账号未授权 → `403` + `insufficient_scope`。
- `WWW-Authenticate` 指向 `https://pi.6260381.xyz/.well-known/oauth-protected-resource`；该元数据端点公开只读。
- 服务凭据验签绑定 `CLOUD_AGENT_APP_ID`（未显式配置时回退到 AGT-108 身份文件的 appId）与 Cloud Auth JWKS；JWKS URL 默认 `https://cloud-auth.tomzlab.cn/.well-known/jwks.json`，可用 `CLOUD_AGENT_MCP_JWKS_URL` 覆盖。缺 appId 或 JWKS 拉取/验签失败一律 fail closed。

## 5. 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `CLOUD_AGENT_PUBLIC_ORIGIN` | `https://pi.6260381.xyz` | 必须是精确 HTTPS origin；用于 resource 与元数据 URL |
| `CLOUD_AGENT_APP_ID` | 空（回退 AGT-108 身份文件 appId） | 本实例 APP_ID；显式配置优先 |
| `CLOUD_AGENT_MCP_JWKS_URL` | `https://cloud-auth.tomzlab.cn/.well-known/jwks.json` | Cloud Auth JWKS；只含公钥，可覆盖为其他环境 |
| `CLOUD_AGENT_MCP_ISSUER` | `mira:cloud-auth` | 可信 issuer |
| `CLOUD_AGENT_AUTH_ORIGIN` | `http://127.0.0.1:8788` | 本机 Cloud Auth，用于 Session 校验 |
| `CLOUD_AGENT_MCP_TOOL_TIMEOUT_MS` | `240000` | `ask` 等待终态上限 |
| `CLOUD_AGENT_MCP_PAGE_SIZE` | `50` | `tools/list` 页大小（1..100） |

## 6. Manifest 对齐

`src/mcp/declaration.mjs` 导出：

- `MCP_TOOL_NAMES = ["ask", "ask_status"]`；
- `MCP_CAPABILITIES[].toolRefs`，与 tool name 精确、区分大小写一致；
- `buildMcpServiceDeclaration()`，AGT-108 manifest 的 `services[]` 应直接内联该片段的 `capabilities`/`toolGovernance`。

测试 `tests/agt-109-mcp-server.test.mjs` 断言 `tools/list` 的实际 tool name 与 `capabilities[].toolRefs` 完全一致。**不要复制第二份 toolRefs 到 manifest。**

## 7. 验证

```bash
npm test
node --test tests/agt-109-mcp-server.test.mjs
```

测试覆盖：发现、分页、头/元数据校验、真实 ask 适配、账号隔离、失败 runtime、401/403、服务凭据负例、manifest toolRefs、gateway 转发。

真实公网 curl 证据需要 AGT-108 的公开 manifest 身份与 Cloud Auth 短票；在当前分支无法诚实声称已完成。

## 8. 未完成 / 风险

- AGT-108 提供 `.well-known/mira-application`、登记验证端点与 `app-identity.json` 实例身份；本卡只提供 manifest 片段，不伪造实例身份。
- 真实 Cloud Auth JWKS 与服务凭据尚未跨仓联调；当前由离线 Ed25519 测试证明校验逻辑。
- 生产部署、Caddy 路由与 `pi.6260381.xyz` DNS/证书不在本卡范围。
