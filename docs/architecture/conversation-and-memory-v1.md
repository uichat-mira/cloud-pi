# Contract: cloud-pi Conversation + Memory v1（B0 评审候选）

> 状态：**评审候选（B0）**。本文只定义协议语义；评审通过前不得据此声称能力已实现。
> 改契约须在同一 PR 同步修改本文。
> 归属：cloud-pi（云 Agent 运行时）。本文不定义 mira-cloud 产品面，也不改 Cloud Auth 的登记 / OAuth / 短票合同。
> 维护者决定（2026-12-12）：对话必须**多轮**并具备**跨会话长期记忆**；手机端入口为 Pi 专属；绑定交互采用方案 A（浏览器授权 + 回前台复查），不引入原生回调。
> 前置：单轮 [Ask + SSE v1](ask-sse-v1.md) 已冻结；本文复用其事件协议，不改变其语义。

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
| POST | `/v1/conversations` | 创建会话 | `201` |
| GET | `/v1/conversations` | 列出当前账号会话 | `200` |
| GET | `/v1/conversations/:conversationId` | 读取会话元信息 | `200` |
| PATCH | `/v1/conversations/:conversationId` | 重命名会话 | `200` |
| DELETE | `/v1/conversations/:conversationId` | 删除会话（可选级联删记忆） | `204` |
| GET | `/v1/conversations/:conversationId/messages` | 读取已终态消息 | `200` |
| POST | `/v1/conversations/:conversationId/messages` | 追加一条用户消息并创建 run | `202` |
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
{ "title": "可选，1–80 字符" }
```

响应 `201`：

```json
{ "conversationId": "c-20261212T031501-a1b2c3", "title": "新会话", "createdAt": "2026-12-12T03:15:01Z", "updatedAt": "2026-12-12T03:15:01Z" }
```

- 未提供 `title` 时由服务端生成：首条用户消息截断（≤48 字节，按 UTF-8 边界截断），**不额外调用模型**。
- 创建会话本身不产生 run、不计费。

### 1.2 GET /v1/conversations

查询参数：`limit`（1–50，默认 20）、`cursor`。响应 `200`：

```json
{
  "conversations": [
    {
      "conversationId": "c-…",
      "title": "…",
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
{ "conversationId": "…", "title": "…", "createdAt": "…", "updatedAt": "…", "turnCount": 3, "lastRunId": "r-…|null" }
```

### 1.4 PATCH /v1/conversations/:conversationId

请求 `{ "title": "1–80 字符" }`，响应 `200` 同 1.3。空标题、超长、控制字符 → `400 INVALID_REQUEST`。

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

- `content`：必填，1–32768 字符（UTF-8 字节数 ≤ 128KB）。
- `maxOutputTokens`：可选，1–4096，默认 4096；不得超过账号剩余额度推算值。
- `clientRequestId`：可选幂等键；同账号同 id 在 10 分钟内重复提交 → 返回**同一个** `runId`（`200` 而非 `202`）。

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

- 同一会话同时只允许一个在飞 run；已有在飞 run 时新消息 → `409 CONFLICT`，客户端应先取消或等待终态。
- 会话不存在 / 不属于当前账号 → `404 NOT_FOUND`。

---

## 2. 多轮上下文

- **服务端历史是唯一真相**：客户端不得提交历史消息，也不得改写历史。
- 每次 run 的输入由服务端组装：`system` + 记忆注入 + 最近 N 轮终态 turn + 当前用户消息。
- 默认 `N = 20` 轮（可配）；输入 token 预算默认 24000（可配）。超限时从最旧开始裁剪，**至少保留最近 2 轮 + 当前用户消息**；`system` 不裁剪，记忆受 §4 预算约束。
- 组装必须确定性：同一存储状态 + 同一配置 → 同一输入序列。
- `meta` 事件增补可解释字段（见 §3）：`contextTurns`、`trimmed`、`memoryIdsUsed`。

---

## 3. 事件协议增量（只增不改）

事件类型、`seq` 规则、心跳、终态唯一性、错误码集合与重连语义**完全沿用** [Ask + SSE v1 §2–§4](ask-sse-v1.md)。

新增的**可选** `meta` 字段（客户端必须忽略未知字段）：

```json
{
  "v": 1,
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
- 排序：当前输入与 `tags` / 关键词的交集优先，其次 `lastUsedAt` 降序。
- **明确不做向量检索**（当前无 embedding 基础设施）；召回必须可解释：命中的 `memoryId` 在 `meta.memoryIdsUsed` 中披露。
- 召回只读当前账号的记忆；跨账号不可见。

### 4.3 删除与隔离

- `DELETE /v1/memory/:memoryId` 立即生效；后续 run 不再召回；已产生的历史回答不回改。
- 删除他人或已删除的记忆 → `404 NOT_FOUND`（不用 403，避免泄漏存在性）。
- 记忆正文不得进入应用日志、错误上报或调试面板。
- 已签发的离线短票不因记忆删除失效；删除只影响服务端数据。

---

## 5. 鉴权：Mira ID 实例短票

- 本文全部端点（含复用的 `/v1/ask*`）**只接受 Mira ID 实例短票**（EdDSA JWS）。拒绝裸 Cloud Session、拒绝其他 audience 的票。
- 校验项（缺一不可）：`issuer = mira:cloud-auth`、`app_id = cloud-pi-6260381`、`service_id = 契约声明的服务`、`aud` 精确等于声明的 `resource`、`exp` / `nbf` 有效、未知 claims 拒绝。
- `accountId` **只**来自 `sub`；请求体或请求头中的账号字段一律忽略。
- 票 TTL ≤ 600s；客户端每个新 run 重新取票。**run 存活期内不因票过期中断**：创建消息与建立 SSE 时校验，之后不再校验。
- 撤销滞后 = 票 TTL（≤600s）；离线票据不声称可瞬时撤销，运维文档须写明该窗口。
- 越权语义：他人 `conversationId` / `memoryId` / `runId` 一律 `404`；路径穿越（如 `c-../`）被拒。
- 传输：仅 HTTPS；事件流禁止压缩（沿用 Ask v1）。

---

## 6. 配额与成本

沿用 [Ask + SSE v1 §6](ask-sse-v1.md)，并补充：

| 维度 | 值 | 超限行为 |
| --- | --- | --- |
| 每账号并发 run | 3（跨会话共享，含 detached 宽限期） | 第 4 个 → `429 RATE_LIMITED` |
| 每会话在飞 run | 1 | 新消息 → `409 CONFLICT` |
| 每账号请求速率 | 10 次/分钟（可配） | `429 RATE_LIMITED` |
| 单次最大输出 token | 4096（可配） | `400 INVALID_REQUEST` |
| 输入预算 | 默认 24000 token（含历史 + 记忆 + system） | 按 §2 裁剪，不报错 |

计量口径：优先使用 provider 返回的 usage；缺失时按字符估算并标 `usageSource: "estimated"`。历史与记忆的输入 token **计入**同一账号日预算，不得绕过。

---

## 7. 生命周期、保留与删除

- 会话、消息与记忆条目保留至用户删除，不自动过期。
- 事件日志仍按 Ask v1：每 run 24h 或 2MB（先到者为准），超期 `410 EVENTS_EXPIRED`，客户端回退 `GET /v1/ask/:runId`。
- 服务端重启：已终态 turn 可读；运行中 run 标记 `error{code:"UPSTREAM_FAILED"}`，不自动重跑。
- 账号停用 / 注销时的会话与记忆处置见 §10 未决项，当前实现不得自行发明保留策略。

---

## 8. 兼容与版本

- 本文为 **conversation v1**；SSE 仍为 `cloud.pi.ask.v1`，只新增可选字段。
- 单轮 `POST /v1/ask` 行为保持不变，但新特性只在 conversation 端点提供。
- 字段只增不改、错误码只增不删；移除字段或改变语义 = 升 `v2`，且双跑一个发布周期。
- 客户端必须容忍未知 `event` 类型与未知字段（前向兼容）。

---

## 9. 验收矩阵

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

**传输（手工，必须做）**

11. `curl -N` 逐帧到达；全程无 `Content-Encoding`。
12. 经 owner-gateway + Caddy 后仍逐帧。

**手机（真机）**

13. 首字上屏 ≤3s（p50）。
14. 飞行模式 10s 恢复：不重复、不丢字。
15. 切换会话后历史与终态一致，删除后列表同步消失。

---

## 10. 未决项（施工前须清零）

1. **resource 粒度**：单服务单 `resource`（如 `https://pi.6260381.xyz/v1`）覆盖 ask / conversations / memory，还是按端点拆多个 `serviceId`？需与 cloud-auth OPS-059 对齐后冻结。
2. **记忆写入策略**：是否允许模型自主写入（默认允许，受工具治理），还是必须用户显式确认。
3. **账号停用 / 注销**时会话与记忆的清除方式与保留期。
4. 上下文轮数、输入预算、记忆条数的默认值是否按模型调整。
5. 会话正文是否需要静态加密。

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
