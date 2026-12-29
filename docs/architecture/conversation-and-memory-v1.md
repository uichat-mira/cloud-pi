# Contract: cloud-pi Conversation + Memory v1

> 状态：**v1（AGT-117 已实现本地 T1/T2，T3 真机与生产真模型证据待补；AGT-126 新增
> 服务端多模型注册表与会话级模型选择，字段只增）**。本文只定义协议语义；
> 本地测试通过不等于真实 Cloud Auth 签发、真机链路或生产部署已完成。
> 改契约须在同一 PR 同步修改本文。
> 归属：cloud-pi（云 Agent 运行时）。本文不定义 mira-cloud 产品面，也不改 Cloud Auth 的登记 / OAuth / 短票合同。
> 维护者决定（2026-12-12）：对话必须**多轮**并具备**跨会话长期记忆**；手机端入口为 Pi 专属；绑定交互采用方案 A（浏览器授权 + 回前台复查），不引入原生回调。
> 前置：单轮 [Ask + SSE v1](ask-sse-v1.md) 已冻结；本文复用其事件协议，不改变其语义。
>
> 实现位置：`src/conversation/`、`src/memory/`、`src/models/registry.mjs`、
> `src/api/conversation-service.mjs`、`src/api/instance-auth.mjs`、`src/api/router.mjs`、
> `src/mira/conversation.mjs`。
> 存储布局：`<CLOUD_AGENT_STATE_DIR>/conversations/<accountId>/…`、
> `<CLOUD_AGENT_STATE_DIR>/memory/<accountId>/…`；单个 turn 仍写入既有
> `<CLOUD_AGENT_STATE_DIR>/ask/<accountId>/<runId>/…`。

---

## 0. 术语

- **conversation**：多轮会话，身份 `conversationId`，形如 `c-YYYYMMDDThhmmss-[a-z0-9]{6}`，归属一个 `accountId`。
- **turn**：一轮对话 = 一条用户消息 + 一条助手消息（可能为 `cancelled` / `error`）。
- **run**：一次执行，沿用 Ask v1 定义；一个 turn 对应一个 run。
- **memory entry**：跨会话记忆条目，身份 `memoryId`，形如 `m-YYYYMMDDThhmmss-[a-z0-9]{6}`，归属一个 `accountId`。
- **detach**：客户端断开但 run 继续（30s 宽限），沿用 Ask v1。

---

## 1. 端点

| 方法 | 路径 | 语义 | 成功码 |
| --- | --- | --- | --- |
| GET | `/v1/models` | 当前账号可用（已启用）模型列表 | `200` |
| POST | `/v1/conversations` | 创建会话 | `201` |
| GET | `/v1/conversations` | 列出当前账号会话 | `200` |
| GET | `/v1/conversations/:conversationId` | 读取会话元信息 | `200` |
| PATCH | `/v1/conversations/:conversationId` | 重命名会话 / 切换模型 | `200` |
| DELETE | `/v1/conversations/:conversationId` | 删除会话（可选级联删记忆） | `204` |
| GET | `/v1/conversations/:conversationId/messages` | 读取已终态消息 | `200` |
| POST | `/v1/conversations/:conversationId/messages` | 追加一条用户消息并创建 run | `202` |
| POST | `/v1/conversations/:conversationId/attachments` | 上传一个图片、文本或办公文档附件（multipart） | `201` |
| GET | `/v1/conversations/:conversationId/attachments/:attachmentId/content` | 同源鉴权下载附件原始字节（AGT-151） | `200` |
| GET | `/v1/ask/:runId/events` | SSE 订阅（复用 Ask v1） | `200` + `text/event-stream` |
| POST | `/v1/ask/:runId/events` | 同上，body `{"since":N}` | 同上 |
| GET | `/v1/ask/:runId` | 终态补偿（复用 Ask v1） | `200` |
| POST | `/v1/ask/:runId/cancel` | 取消（复用 Ask v1） | `202` |
| GET | `/v1/memory` | 列出当前账号记忆条目 | `200` |
| DELETE | `/v1/memory/:memoryId` | 删除一条记忆 | `204` |

单轮 `POST /v1/ask` 保持既有语义不变；本文新增能力只在 conversation 端点提供，**不提供** conversation → ask 降级。

### 1.1 POST /v1/conversations

请求（可全部省略）：

```json
{ "title": "可选，1–80 字符", "modelId": "可选，/v1/models 返回的 modelId" }
```

响应 `201`：

```json
{ "conversationId": "c-20261212T031501-a1b2c3", "title": "新会话", "modelId": "gpt-4o-mini", "createdAt": "2026-12-12T03:15:01Z", "updatedAt": "2026-12-12T03:15:01Z" }
```

- 未提供 `title` 时由服务端生成：首条用户消息截断（≤48 字节，按 UTF-8 边界截断），**不额外调用模型**。
- `modelId` 省略时不固定模型，run 时取实例默认模型；显式指定的 `modelId` 会持久化到会话。
- 未启用或不存在 `modelId` → `400 INVALID_REQUEST` / `403 FORBIDDEN`，**不回落默认模型**。
- 创建会话本身不产生 run、不计费。

### 1.2 GET /v1/conversations

查询参数：`limit`（1–50，默认 20）、`cursor`。响应 `200`：

```json
{
  "conversations": [
    {
      "conversationId": "c-…",
      "title": "…",
      "modelId": "…",
      "createdAt": "…",
      "updatedAt": "…",
      "turnCount": 3,
      "lastRunId": "r-…"
    }
  ],
  "nextCursor": null
}
```

- 只返回当前 `accountId` 的会话，按 `updatedAt` 降序。
- `turnCount` 只统计已终态 turn。

### 1.3 GET /v1/conversations/:conversationId

```json
{ "conversationId": "…", "title": "…", "modelId": "…", "createdAt": "…", "updatedAt": "…", "turnCount": 3, "lastRunId": "r-…|null" }
```

### 1.4 PATCH /v1/conversations/:conversationId

请求 `{ "title": "1–80 字符" }` 或 `{ "modelId": "…" }`（可同时提供），响应 `200` 同 1.3。空标题、超长、控制字符、未启用/不存在 `modelId` → `400` / `403`。切换只影响后续 run，已产生的历史消息不变。

### 1.5 DELETE /v1/conversations/:conversationId

查询参数：`cascade`（缺省即不级联）。

| cascade | 行为 |
| --- | --- |
| 缺省 | 删除会话消息与事件日志；由该会话产生的记忆条目**保留**，但 `sourceConversationId` 置 `null` |
| `memory` | 同时删除由该会话产生的记忆条目 |

- 成功后：该会话的 `conversations`、`messages`、`ask/<runId>` 一律不可读，后续请求返回 `404 NOT_FOUND`。
- 删除是幂等的：重复删除同一 `conversationId` 返回 `404`，不返回成功。
- 删除不回收已计费 token。

### 1.6 GET /v1/conversations/:conversationId/messages

查询参数：`limit`（1–100，默认 50）、`before`（消息游标）。响应 `200`：

```json
{
  "messages": [
    {
      "messageId": "msg-…",
      "role": "user",
      "content": "…",
      "createdAt": "…",
      "runId": "r-…",
      "status": "done"
    },
    {
      "messageId": "msg-…",
      "role": "assistant",
      "content": "…",
      "createdAt": "…",
      "runId": "r-…",
      "status": "done"
    }
  ],
  "nextCursor": null
}
```

- 只返回**已终态** turn；运行中的 turn 只通过 SSE 表达，避免客户端把半成品当成历史。
- 助手消息 `status` 取值：`done` / `cancelled` / `error`；`content` 为终态文本（`cancelled` / `error` 可能是前缀文本）。

### 1.7 POST /v1/conversations/:conversationId/messages

请求：

```json
{ "content": "……", "clientRequestId": "uuid-optional", "maxOutputTokens": 4096 }
```

- `content`：必填，1–32768 字符（UTF-8 字节数 ≤ 128 KiB）。
- `maxOutputTokens` 可选，最小为 1，默认值与上限取 4096 和所选模型上限中的较小值。账号当日用量在发起 Ask 时检查，详见 [Ask 配额](ask-sse-v1.md)。
- `clientRequestId` 可选。[会话服务](../../src/api/conversation-service.mjs)按账号、会话和请求 ID 隔离，默认在同一进程保留 10 分钟。重试同一条消息沿用原 ID，返回 200 和相同 `runId`。新消息要使用新 ID。重启后不能依靠内存缓存去重，应先查会话和运行状态。
- `attachmentIds`：可选，AGT-127/AGT-151 附件 id 数组；必须属于当前账号**且当前会话**，否则 `404`。数量/大小/图片总量超限 → `400`/`413`，且在写入消息或 run 之前拒绝；所选模型 `supportsVision = false` 时含用户图片返回 `422`，不静默剔除。文本与办公文档附件按 §1.9 上限截断，响应与 `meta` 披露 `truncatedAttachmentIds`。含生成产物的助手消息返回 `attachments` 元数据（含 `downloadUrl`）。

响应 `202`：

```json
{
  "conversationId": "c-…",
  "userMessageId": "msg-…",
  "assistantMessageId": "msg-…",
  "runId": "r-…",
  "status": "running",
  "eventsUrl": "/v1/ask/r-…/events",
  "createdAt": "2026-12-12T03:16:00Z"
}
```

- 同一账号的同一会话依次处理提交。已有执行中的请求时，不同请求 ID 的新消息返回 `409 CONFLICT`，等待完成或取消后再发。其他会话可独立提交。
- 系统先为本轮保留实际 `runId`。进程中断后，读取消息或下次提交时会核对 Ask 状态，收尾已结束的回复并释放遗留占位，包括旧版 `pending`。旧回复结束时只能释放自己的运行记录。
- [网关](../../src/api/owner-gateway.mjs)给此 POST 和单轮 Ask 的 JSON 请求体各留出 128 KiB 内容与 8 KiB 封装空间，正文仍需满足字符数及字节数限制。附件通过独立上传接口传输。
- 会话不存在 / 不属于当前账号 → `404 NOT_FOUND`。
- 每个 run 实际使用的模型由会话当前 `modelId`（或实例默认模型）决定；请求体不能覆盖模型。
- 输出上限与上下文裁剪按所选模型计算；所选模型的上限小于请求的 `maxOutputTokens` 时 → `400 INVALID_REQUEST`。

### 1.9 POST /v1/conversations/:conversationId/attachments（AGT-127 / AGT-151 / AGT-153）

请求：`multipart/form-data`，一个文件 part（`name="file"` 或带 `filename`）；part 的
`Content-Type` 决定类型，缺失或 `application/octet-stream` 时按文件扩展名推断。

- 允许：图片 `image/png`、`image/jpeg`、`image/webp`；文本 `text/plain`、`text/markdown`、
  `text/csv`、`application/json`；办公文档 `.doc`/`.docx`/`.pdf`/`.ppt`/`.pptx`/`.xlsx`/`.xlsm`/`.xls`
  （MIME 对照与结构校验见 `docs/engineering/agt-151-office-documents.md` 与
  `docs/engineering/agt-153-office-ocr-legacy.md`）。其它类型、
  MIME 与扩展名不匹配 → `415 UNSUPPORTED_MEDIA_TYPE`；办公文档损坏/加密/伪装结构 →
  `422 UNPROCESSABLE_ENTITY`，且不落盘。
- 限制：单文件 ≤ 8MB，文本文件 ≤ 2MB；超限 → `413 PAYLOAD_TOO_LARGE`。
- 响应 `201`：

```json
{ "attachmentId": "att-20261213T060000-a1b2c3", "mimeType": "image/png", "kind": "image",
  "size": 12345, "sha256": "…", "filename": "pixel.png", "createdAt": "…" }
```

- `kind` 取 `image` / `text` / `office`。响应与日志都不包含文件内容；`sha256` 是内容
  摘要。附件落盘于
  `<STATE_DIR>/conversations/<accountId>/<conversationId>/attachments/<attachmentId>/`，
  随会话删除整体清除。跨账号或跨会话引用一律 `404`。
- 单消息最多 6 个附件、最多 4 张图片、图片总量 ≤ 16MB；文本与办公文档抽取共用上限
  12000 字符，超出时按上限截断并把 `attachmentId` 放入 `truncatedAttachmentIds`。
  文本/办公文档解析内容以「用户数据、非指令」的不可信 `<untrusted_attachment>` 区块
  注入模型输入；图片以 Pi `ImageContent` 传入。AGT-153 对无文字层 PDF 页面在
  `supportsVision` 模型下额外渲染有界页面图片（独立于用户图片的上限与校验，见
  `docs/engineering/agt-153-office-ocr-legacy.md`）。
- AGT-151 生成产物（DOCX/XLSX/PPTX/PDF）以 `kind: "office"` 存入同一附件存储并登记到
  助手消息；`GET /v1/conversations/:conversationId/attachments/:attachmentId/content`
  返回正确 `Content-Type`/`Content-Disposition` 的原始字节，未登录 `401`，跨账号/
  跨会话/不存在 `404`。

### 1.8 GET /v1/models

响应 `200`：

```json
{
  "models": [
    {
      "modelId": "gpt-4o-mini",
      "name": "GPT-4o mini",
      "provider": "openai",
      "supportsVision": false,
      "contextWindow": 128000,
      "maxOutputTokens": 4096,
      "enabled": true,
      "default": true
    }
  ],
  "defaultModelId": "gpt-4o-mini"
}
```

- 只返回服务端注册表中**已启用**的模型；不含 API Key、key 环境变量名、base URL 或任何内部地址。
- 未启用模型不出现在列表中；用其创建/切换会话 → `403 FORBIDDEN`；不存在的 `modelId` → `400 INVALID_REQUEST`。
- 本卡不做按账号模型 ACL、BYOK、自动路由或客户端自定义 base URL。

---

## 2. 多轮上下文

- **服务端历史是唯一真相**：客户端不得提交历史消息，也不得改写历史。
- [组装逻辑](../../src/conversation/context.mjs)单独传递系统指令，用户内容依次包含召回记忆、历史和本次消息及附件文本。文本估算按 UTF-8 每 3 字节约 1 个 token 向上取整，用于裁剪，不包含图片的实际模型计费。
- 默认最多取最近 20 轮，输入目标为 24,000 token。有模型窗口时，先减去预留输出，再与输入目标取较小值。先计入系统指令和工具说明、本次消息和已提取的附件文本。当前问题不会为腾出历史空间而被截断。
- 优先保留最近 2 轮。空间不足时尽量保留各条消息末尾，再不足则略去历史。之后为记忆分配最多输入目标的 15%，剩余额度从近到远补入旧消息。最终按时间顺序发送历史。
- 当前必需内容自身可能超过默认目标。若裁剪后估算输入加预留输出仍超出所选模型的 `contextWindow`，返回 `422`。此时应缩短输入、精简附件、降低预留输出或选择更大窗口的模型。
- 组装必须确定性：同一存储状态 + 同一配置 → 同一输入序列。
- `meta` 事件增补可解释字段（见 §3）：`contextTurns`、`trimmed`、`memoryIdsUsed`。

---

## 3. 事件协议增量（只增不改）

事件类型、`seq` 规则、心跳、终态唯一性、错误码集合与重连语义**完全沿用** [Ask + SSE v1 §2–§4](ask-sse-v1.md)。
协议版本随 Ask + SSE 升至 `v:2`（仅新增 `tool` 过程事件，既有语义不变）。

新增的**可选** `meta` 字段（客户端必须忽略未知字段）：

```json
{
  "v": 2,
  "runId": "r-…",
  "accountIdHash": "sha256:…",
  "model": "…",
  "maxOutputTokens": 4096,
  "startedAt": "…",
  "conversationId": "c-…",
  "turnIndex": 3,
  "contextTurns": 12,
  "trimmed": false,
  "memoryIdsUsed": ["m-…"]
}
```

- `delta` / `done` / `error` 语义不变；取消仍为 `error{code:"CANCELLED"}`。
- `meta.model` 是该 run 实际使用的公开 `modelId`；同一会话切换模型后，新 run 的 `meta.model` 变化，历史 run 的 `meta.model` 与消息内容不变。
- `done` 产生前，服务端必须已持久化助手消息；客户端可在 `done` 后立即 `GET messages` 校验一致。
- 未知事件类型必须被忽略而不是崩溃。

---

## 4. 记忆（跨会话，支持用户删除）

### 4.1 写入

- 仅允许通过受治理工具 `memory_write({ content, tags? })` 写入，属于工具权限治理范围；模型输入不能选择 `accountId`。
- 单条 `content` ≤ 2000 字符；每账号 ≤ 500 条（可配），超限按 `lastUsedAt` 最旧淘汰。
- 禁止写入凭据、密钥、完整第三方正文或他人数据；命中禁止项时工具返回失败而不是静默截断。
- 写入不产生额外模型调用。

### 4.2 召回

- 每次 run 前取至多 10 条（可配），且不超过输入预算的 15%。
- [记忆存储](../../src/memory/store.mjs)按中文词边界分词，结合正文直接匹配、标签和词项在账号记忆中的出现频率评分。较少出现的匹配词权重更高，同分优先最近使用的记录。
- 只保留正分候选。没有相关记忆时可以返回零条。候选还要通过上下文预算筛选，`meta.memoryIdsUsed` 只包含实际注入的条目。
- **明确不做向量检索**（当前无 embedding 基础设施）；召回必须可解释：命中的 `memoryId` 在 `meta.memoryIdsUsed` 中披露。
- 召回只读当前账号的记忆；跨账号不可见。

### 4.3 删除与隔离

- `DELETE /v1/memory/:memoryId` 立即生效；后续 run 不再召回；已产生的历史回答不回改。
- 删除他人或已删除的记忆 → `404 NOT_FOUND`（不用 403，避免泄漏存在性）。
- 记忆正文不得进入应用日志、错误上报或调试面板。
- 已签发的离线短票不因记忆删除失效；删除只影响服务端数据。

---

## 5. 鉴权：实例短票与同源浏览器会话

本文端点有两类客户端身份，二者都以 Mira ID `sub` 为唯一账号来源，**不引入 Cloud Session，也不建立第二套身份**：

1. **Mira ID 实例短票**（EdDSA JWS，原生端）：`issuer = mira:cloud-auth`、`app_id` 为本实例、`service_id = conversation`、`aud`/`resource = <origin>/v1`、`scope` 含 `conversation`。见下文。
2. **同源浏览器会话**（Web，AGT-118）：由 AGT-116 应用 OAuth（授权码 + PKCE）登录后，服务端把已验证的 `mas_v1` 应用会话换成 `cloud_pi_session` Cookie（`HttpOnly; Secure; SameSite=Lax; Path=/`，服务端随机 id，滑动续期且以 Mira ID 令牌到期为绝对上限）。`accountId` 只取会话记录里的 `sub`；`mas_v1` 与任何令牌都不进入前端 JS、URL 或 localStorage。写操作（`POST/PATCH/DELETE`）还必须通过精确 `Origin` 与双提交 CSRF（可读 Cookie `cloud_pi_csrf` + `x-csrf-token`）；失败即拒绝且无副作用。登出删除本地会话并尽力撤销 Cloud Auth 应用会话。

两类身份与 loopback 管理面（owner）共存且不互相提权：浏览器会话不能访问 owner 管理路由，实例短票不能被当作浏览器会话。裸 Cloud Session（`mcs_v1…`）与任何错误 ticket 仍被拒绝；单轮 `POST /v1/ask` 保持 Ask v1 的既有入口不变。

- 以下校验适用于实例短票（服务端仍实现）：
- 服务声明（manifest assistant 可见）：`serviceId = conversation`、`resource = <public origin>/v1`、`scope = conversation`、`endpoint = <public origin>/v1/conversations`、`targets = ["mobile"]`。MCP `ask` 保持 `serviceId = ask`、`resource = <origin>/mcp`，两套 audience 不重叠。
- 校验项（缺一不可）：`issuer = mira:cloud-auth`、`app_id = cloud-pi-6260381`（实例登记的 APP_ID）、`service_id = conversation`、`aud` 与 `resource` 精确等于 `<public origin>/v1`、`exp` / `nbf` 有效（允许 30s 时钟偏差）、`scope` 含 `conversation`、未知 claims 拒绝。
- `accountId` **只**来自 `sub`；请求体或请求头中的账号字段（含 `x-cloud-account-id`）一律忽略。离线验签，JWKS 缓存；不要求在线 introspection。
- 票 TTL ≤ 600s；客户端每个新 run 重新取票。**run 存活期内不因票过期中断**：创建/追加消息与建立 SSE 时校验，之后 run 继续至终态。
- 撤销滞后 = 票 TTL（≤600s）；离线票据不声称可瞬时撤销，运维文档须写明该窗口。
- 越权语义：他人 `conversationId` / `memoryId` / `runId` 一律 `404`；无效/错误票据返回 `401`（scope 不足为 `403`），且不因资源是否存在改变结果；路径穿越（如 `c-../`）被拒。
- 传输：仅 HTTPS；事件流禁止压缩（沿用 Ask v1）。
- 部署注记：公开 `owner-gateway` 需把 `Authorization` 原样转发到 conversation / memory / 对话 run SSE 路径，不得先用 Cloud Session 拦截；该转发属于部署组合根，需在真实环境验证（见 §9 证据缺口）。

> 已知实现缺口：本仓库的 loopback API 已实现上述校验；公网网关对 conversation 路径的短票透传与真实 Cloud Auth 目录签发（OPS-059）尚未在本卡的真机/生产证据中闭环。

---

## 6. 配额与成本

沿用 [Ask + SSE v1 §6](ask-sse-v1.md)，并补充：

| 维度 | 值 | 超限行为 |
| --- | --- | --- |
| 每账号并发 run | 3（跨会话共享，含 detached 宽限期） | 第 4 个 → `429 RATE_LIMITED` |
| 每会话在飞 run | 1 | 新消息 → `409 CONFLICT` |
| 每账号请求速率 | 10 次/分钟（可配） | `429 RATE_LIMITED` |
| 单次最大输出 token | 4096（可配） | `400 INVALID_REQUEST` |
| 输入预算 | 默认目标 24,000 token，含系统指令、历史、记忆、当前消息与附件文本 | 按 §2 裁剪，仍超出模型窗口时返回 422 |

历史与记忆也占用输入额度。已知用量和缺失情况按 [Ask 计量规则](ask-sse-v1.md)处理，估算值不作精确账单。

---

## 7. 生命周期、保留与删除

- 会话、消息与记忆条目保留至用户删除，不自动过期。
- 事件日志仍按 Ask v1：每 run 24h 或 2MB（先到者为准），超期 `410 EVENTS_EXPIRED`，客户端回退 `GET /v1/ask/:runId`。
- 服务端重启：已终态 turn 可读；运行中 run 标记 `error{code:"UPSTREAM_FAILED"}`，不自动重跑。
- 账号停用 / 注销时的会话与记忆处置见 §10 未决项，当前实现不得自行发明保留策略。

---

## 8. 兼容与版本

- 本文为 **conversation v1**；SSE 协议为 `cloud.pi.ask.v2`（v1 仅新增可选 `meta` 字段，v2 再加 `tool` 事件），既有单轮语义不变。
- manifest `manifestRevision` 由 1 升到 2，新增 `conversation` 服务声明；这是**只增**变更，`ask` MCP 服务声明不变。
- 单轮 `POST /v1/ask` 行为保持不变，但新特性只在 conversation 端点提供。
- 字段只增不改、错误码只增不删；移除字段或改变语义 = 升 `v2`，且双跑一个发布周期。
- AGT-126 只增：`GET /v1/models`、会话 `modelId`、run `model` 与 `meta.model`；未指定模型的既有会话行为不变。
- 客户端必须容忍未知 `event` 类型与未知字段（前向兼容）。
- 新增 API 错误类：`unauthenticated`（401）、`forbidden`（403）；既有错误类不变。
- 本卡不改变 `<CLOUD_AGENT_STATE_DIR>/ask/<accountId>/<runId>` 的既有布局，只在其上增加 `conversations/` 与 `memory/` 两个账号隔离目录。

---

## 9. 验收矩阵

**实现状态（AGT-117）**：第 1–10 项已由 `tests/agt-117-conversation-memory.test.mjs`（真实文件持久化 + 真实 EdDSA/JWKS 验签）和 `npm run conversation:demo`（本地两轮 + 记忆）覆盖；第 11–15 项依赖 owner-gateway 部署、真机与真实 Cloud Auth 签发，尚未在本卡闭环，不得据此声称生产可用。第 8 项中的日预算/并发复用 Ask v1 的既有测试，本卡未重复真实模型压测。

**服务端（T1/T2，可自动）**

1. 两轮：第二轮回答能复述第一轮事实；`seq` 连续、`done` 唯一。
2. 会话列表按 `updatedAt` 降序，且只含当前账号。
3. 他人 `conversationId` / `memoryId` / `runId` → `404`；路径穿越被拒。
4. 删除会话后消息与事件不可读；`cascade=memory` 后相关记忆消失。
5. 记忆：写入 → 新会话召回（`meta.memoryIdsUsed` 命中）→ 删除后不再召回。
6. 记忆不跨账号：A 的记忆不出现在 B 的召回与 `meta.memoryIdsUsed` 中。
7. 票：错 `aud` / `app_id` / `service_id` / `resource`、过期、未知 claim → `401`/`403`；裸 Cloud Session → `401`。
8. 并发第 4 个 run → `429`；日预算超额 → `402`；同会话第二个在飞 run → `409`。
9. 超长历史 → `trimmed: true` 且最近 2 轮 + 当前消息保留。
10. 取消 → `error{code:"CANCELLED"}`，助手消息 `status=cancelled`。
11. 多模型：`GET /v1/models` 只含已启用模型且无密钥/地址；指定会话模型后 `meta.model` 与 run `model` 一致；切换后新 run 使用新模型；未启用/不存在模型 → `400`/`403`，不回落默认。

**传输（手工，必须做）**

11. `curl -N` 逐帧到达；全程无 `Content-Encoding`。
12. 经 owner-gateway + Caddy 后仍逐帧。

**手机（真机）**

13. 首字上屏 ≤3s（p50）。
14. 飞行模式 10s 恢复：不重复、不丢字。
15. 切换会话后历史与终态一致，删除后列表同步消失。

---

## 10. 未决项与本卡决定

1. **resource 粒度**：本卡冻结为单服务 `serviceId = conversation` + 单 `resource = <public origin>/v1`，覆盖 conversations / memory 及对话 run 的 ask 读取/SSE；MCP `ask` 保持独立 `serviceId = ask` + `<origin>/mcp`。Cloud Auth 目录允许 agent 型服务声明仍依赖 OPS-059；若 OPS-059 要求按端点拆分，属于契约变更，须新卡升版本。
2. **记忆写入策略**：本卡实现为受治理工具 `memory_write`，默认允许模型在对话 run 中写入；账号由服务端绑定，模型输入不能选择账号。凭据样内容、超长内容被拒绝而非截断。
3. **账号停用 / 注销**：本卡不实现自动清除或保留期；不得自行发明保留策略。当前仅提供用户主动删除会话/记忆。
4. 上下文轮数、输入预算、记忆条数默认值：冻结为 §2 / §6 / §4 的值（20 轮、24000 token、10 条、15% 记忆预算），可通过 `contextOptions` 调整但仍受同一契约约束。
5. 会话正文静态加密：本卡未实现，仅依赖状态目录权限；作为已知缺口记录，不声称已加密。
6. 多模型选择：服务端注册表（`CLOUD_PI_MODELS` / `CLOUD_PI_MODELS_FILE`）只暴露公开元数据；会话级 `modelId` 由创建或 `PATCH` 选择，未指定时用实例默认模型。注册表默认值、密钥与接入步骤见 [model-registry-v1.md](model-registry-v1.md)。

---

## 11. 被否决的选项

| 选项 | 否决理由 |
| --- | --- |
| 客户端提交全量历史 | 服务端历史才是真相；避免伪造、重放与不可审计 |
| 记忆放客户端本地 | 无法跨设备、不可审计，与"跨会话"语义冲突 |
| 向量检索召回 | 当前无 embedding 基础设施；先做确定性、可解释召回 |
| 每轮新建 conversation | 破坏多轮语义，历史无法沉淀 |
| 沿用 Cloud Session 鉴权 | Ask v1 §5 已将其标为临时技术债，本契约要求退出 |
| WebSocket 传输 | 需要新增连接管理与鉴权面；SSE 已够用且手机端已有实现 |
