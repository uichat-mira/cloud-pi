# 烤派 Ask 与 SSE 协议（v1 和兼容扩展）

> [统一入口](../../src/app.mjs)已装配 [Ask 服务](../../src/api/ask-service.mjs)、[事件存储](../../src/ask/store.mjs)、[配额](../../src/ask/quota.mjs)和 [Pi 运行时](../../src/ask/runtime.mjs)。执行仍需可用的模型配置。
> AGT-124 在 **v2** 中新增 `tool` 过程事件（见 §2），既有事件类型与字段语义保持不变。
> 本文只冻结协议语义；改契约须在同一 PR 同步修改本文。
> 归属：cloud-pi（云 Agent 运行时）。本文不定义 mira-cloud 产品面，也不改 Cloud Auth 契约。
> 决策已定：乙档（任何有效 Cloud Auth 会话可用）+ 真流式（SDK `text_delta`，禁止假分块）。

---

## 0. 术语

- **ask**：一次单轮问答。产出 = 一个 run + 一条事件流。
- **run**：一次执行，身份 `r-YYYYMMDDThhmmss-[a-z0-9]{6}`，归属一个 `accountId`。
- **事件**：SSE 帧，带单调递增 `seq`。
- **detach**：客户端断开但 run 继续（30s 宽限）。

---

## 1. 端点

| 方法 | 路径 | 语义 | 成功码 |
| --- | --- | --- | --- |
| POST | `/v1/ask` | 创建一次问答 run | `202` |
| GET | `/v1/ask/:runId` | 查询终态与完整回答（非流式补偿） | `200` |
| GET | `/v1/ask/:runId/events` | SSE 订阅（支持 `Last-Event-ID`） | `200` + `text/event-stream` |
| POST | `/v1/ask/:runId/events` | 同上，body `{"since":N}`（给不支持 GET-SSE 的客户端） | 同上 |
| POST | `/v1/ask/:runId/cancel` | 取消 | `202` |

### 1.1 POST /v1/ask

请求：

```json
{ "prompt": "……", "maxOutputTokens": 4096, "clientRequestId": "uuid-optional" }
```

- `prompt`：必填，1–32768 字符（UTF-8 字节数 ≤ 128 KiB）。
- `maxOutputTokens` 可选，范围 1–4096，默认 4096。运行时将上限传给 Pi。上游因输出长度停止时，终态为 `done`，`finishReason` 为 `length`。日预算的检查时点见 §6。
- `clientRequestId` 可选。单轮 Ask 在同一服务进程中按账号缓存请求，默认窗口 10 分钟。首次创建返回 202，窗口内同键重试返回 200 和同一 `runId`。多轮消息另按[会话隔离](conversation-and-memory-v1.md)。进程重启后优先查询已知的 `runId`。

响应 `202`：

```json
{
  "runId": "r-20261210T124501-a1b2c3",
  "status": "running",
  "eventsUrl": "/v1/ask/r-20261210T124501-a1b2c3/events",
  "createdAt": "2026-12-10T12:45:01Z"
}
```

### 1.2 GET /v1/ask/:runId

```json
{
  "runId": "…", "status": "done|running|error|cancelled",
  "answer": "完整文本（done 时有）",
  "finishReason": "stop|length|error|cancelled|null",
  "usage": { "inputTokens": 0, "outputTokens": 0, "usageSource": "provider|estimated" },
  "createdAt": "…", "startedAt": "…", "endedAt": "…",
  "lastEventSeq": 42
}
```

### 1.3 SSE 事件流

请求头（客户端）：`Authorization: Bearer <mcs_v1…>`、`Accept: text/event-stream`、可选 `Last-Event-ID: N`。

响应头（服务端，缺一不可）：

```
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-store
X-Accel-Buffering: no
Connection: keep-alive
```

**禁止**对事件流启用 gzip/br/zstd 压缩。

---

## 2. 事件协议 `cloud.pi.ask.v2`（兼容 v1）

> v2 只新增 `tool` 事件类型；`meta` / `delta` / `done` / `error` 的类型与字段语义不变。
> v1 客户端按 §2.8 忽略未知事件类型，仍能正常渲染文本答案（见 §8 版本策略）。

```
id: 1
event: meta
data: {"v":2,"runId":"r-…","accountIdHash":"sha256:…","model":"…","maxOutputTokens":4096,"startedAt":"…"}

id: 2
event: tool
data: {"seq":2,"phase":"started","name":"research_web_search","summary":"正在搜索"}

id: 3
event: tool
data: {"seq":3,"phase":"finished","name":"research_web_search","ok":true,"durationMs":912,"summary":"已获 3 条结果"}

id: 4
event: delta
data: {"seq":4,"text":"你"}

id: 5
event: done
data: {"seq":5,"finishReason":"stop","usage":{"inputTokens":11,"outputTokens":42,"usageSource":"provider"},"durationMs":8123}
```

规则：

1. `id` 与 `data.seq` 必须相同且**严格单调递增**，从 1 开始，无洞。
2. 事件类型封闭集合（v2）：`meta`、`delta`、`tool`、`done`、`error`。再新增类型 = 破坏性变更（升 `v`）。
3. 终态有且只有一个：`done` 或 `error`，出现后服务端关闭连接。
4. `error` 结构：

```json
{"seq":9,"code":"RATE_LIMITED","message":"…","retryable":true,"retryAfterMs":3000}
```

`code` 封闭集合：`INVALID_REQUEST`、`UNAUTHENTICATED`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`RATE_LIMITED`、`BUDGET_EXCEEDED`、`TIMEOUT`、`TOOL_BUDGET_EXHAUSTED`、`UPSTREAM_FAILED`、`CANCELLED`、`EVENTS_EXPIRED`（AGT-166 新增 `TOOL_BUDGET_EXHAUSTED`：运行级工具调用预算触顶，`retryable:false`，提示用户简化请求后重试；已有部分 `delta` 会保留）。
客户端**只按 code 分支**，不解析 `message`。

5. 心跳：每 15s 发送一行注释 `: ping`（**不是事件**，不占 seq，不触发客户端状态变化）。
6. `delta.text` 是**增量片段**，不是全量；客户端自行拼接。
7. 服务端建议合并写出：≥30ms 或 ≥120 字符才 `res.write` 一次（降低帧数、避免手机端抖动）。
8. 合法解码：未知字段忽略；未知事件类型必须忽略而不是崩溃。
9. `tool` 是过程事件，**不参与** `answer` 拼接、不改变终态，可穿插在 `delta` 之间：
   - `phase`：`"started"` | `"finished"`；
   - `name`：工具名（稳定标识，不含参数）；
   - `summary`：可选摘要。只允许工具名、域名级主机（`host`，不含路径/查询）、命中数量等；
     **不得**包含搜索查询串、完整 URL 路径/查询、页面全文、工具参数或任何凭据；
   - `durationMs`：仅 `finished` 可选，整数毫秒；
   - `ok`：仅 `finished`，工具是否成功；
   - `cancelled`：仅 `finished`，run 被取消时对未完成步骤收敛为 `true`。
   - 客户端映射：`started` → 既有“工具运行中”（移动端 `tool-running`），`finished` → 既有“工具结果”
     （移动端 `tool-result`）；两端复用同一语义，不新增第二套事件模型。步骤数量受 run 的工具预算约束，
     客户端按列表追加而不是逐条弹窗，避免刷屏。
10. 取消收敛：run 以 `cancelled` 结束前，所有仍为 `started` 的 `tool` 步骤必须先补一个
    `phase:"finished"`、`ok:false`、`cancelled:true`、`summary:"已取消"` 的帧，再发送终态 `error{code:"CANCELLED"}`。

---

## 3. 续传与去重

- 客户端重连带 `Last-Event-ID: N`（或 `POST /events` body `{"since":N}`），服务端从 `N+1` 重放后接实时流。
- 客户端必须按 `seq` 去重：边界可能重复投递（重放与实时流衔接处）。
- 事件日志保留 **24h 或 2MB（先到者为准，按 run 计）**；超期 → `410` + `error{code:"EVENTS_EXPIRED"}`，客户端应改用 `GET /v1/ask/:runId` 取终态。
- `since` 大于 `lastEventSeq`：返回空重放并挂实时流（不报错）。
- 终态产生后再订阅时，只重放游标以后的留存事件，读完关闭。客户端按序号处理已有的 `done` 或 `error`。

---

## 4. 取消与 detach

| 触发 | 行为 |
| --- | --- |
| 客户端 `POST /cancel` | 立即 abort，`status=cancelled`，发 `error{code:"CANCELLED",retryable:false}` 后关闭 |
| 最后一名订阅者断开 | 记录 `detachedAt`，保留 30 秒继续执行。宽限内重新订阅时取消计时并清除断开标记 |
| 宽限到期仍无订阅者 | abort，`status=cancelled`，`cancelledBy="disconnect"` |
| 服务端重启 | 启动时检查未收尾的运行记录，复用已写入的终态。缺少终态时记录 `UPSTREAM_FAILED`，不自动重跑 |

回答和已知用量先写入快照，再记录终态事件。如果进程在事件已写入、状态尚未更新时退出，`recoverInterruptedRuns()` 按末帧还原完成、取消或失败，保留 `length`，不追加第二个错误。旧记录缺少回答时，只有事件从第 1 帧完整保留才尝试拼接 `delta`。对于已裁剪的事件，不用尾部片段冒充完整回答。

---

## 5. 认证、账号与隔离

- 身份**只**来自 `GET /v1/auth/session` 的 `data.account.id`；请求体/头里的任何 account 字段一律忽略。
- 会话校验缓存：TTL **45s**（30–60s 区间中值），key = `sha256(token)`；**吊销最长滞后 45s**，写进运维文档。
- 令牌口径：单轮 `POST /v1/ask` 暂复用 Cloud Auth 会话令牌 `mcs_v1`（**临时技术债**）。多轮会话与记忆端点已按 [Conversation + Memory v1](conversation-and-memory-v1.md) §5 退出该技术债，改用 Mira ID 实例短票；单轮入口保持既有兼容行为，后续可单独迁移。
- 存储布局：`<CLOUD_AGENT_STATE_DIR>/ask/<accountId>/<runId>/{run.json,events.jsonl}`。
- `runId` 必须匹配 `^r-[0-9]{8}T[0-9]{6}-[a-z0-9]{6}$` 并做规范化路径校验（防穿越）。
- 越权语义：他人 run → **404 `NOT_FOUND`**（不用 403，避免泄漏存在性）。
- 管理面 `/v1/runs*` 保持 owner-only；`/v1/schedules*` 自 AGT-130 起按帐号隔离开放（`accountId` 来自已验证会话/实例票，跨帐号一律 `404`），结果默认投递到该帐号自己的会话。

---

## 6. 配额与成本

| 维度 | 值 | 超限行为 |
| --- | --- | --- |
| 每账号并发 ask | **3**（在飞 run 数，含 detached 宽限期内） | 第 4 个 → `429 RATE_LIMITED` + `retryAfterMs` |
| 每账号请求速率 | 10 次/分钟（可配） | `429 RATE_LIMITED` |
| 每账号日 token 预算 | **500,000,000**（已定） | `402 BUDGET_EXCEEDED`（不静默降级） |
| 单次最大输出 token | 4096（可配） | `400 INVALID_REQUEST` |
| 组织级日预算 | 代码默认 2,000,000,000 | 当前同账号预算一样返回 `402 BUDGET_EXCEEDED` |
| 告警阈值（设计目标） | 账号 80% / 组织 80% | 需另行验证打点与日报 |

> **并发 3 的连带含义**（写进实现要求）：
> - 单账号最多 **3 条并发 SSE 连接**；网关与该账号的连接数上限要按 3 配，不能按 1 配。
> - "在飞"包含 `detached` 宽限期内的 run（断开 30s 内仍算占用一格），否则会出现"断开重连 × N 次"绕过并发闸。
> - 并发 3 × 输出 4096 token × 每账号 500M/日：成本上限仍由日预算兜底，但**峰值内存与上游并发**要按 3 倍估。
> - 并发计数必须在**创建 run 时原子占用**、在 run 终态（或宽限期结束）释放；不能用"连接数"代替，否则重连会误判。

[配额模块](../../src/ask/quota.mjs)在创建运行前检查已累计的当日用量。它没有按本次最大输出量预扣额度，因此仍在执行的请求可能令当天总量超过预算。配置默认值也不能代表具体站点的账单上限。

执行结果带有供应商用量时，正常完成、失败、超时或取消都保留已报告的数据。没有收到用量时，估算或缺失值不能用作精确账单。对已经取消且上游没有回传结果的请求，也不能据此断定没有产生费用。

---

## 7. 日志与隐私

- 禁止把 `delta` 正文、完整 `prompt` 写入应用日志；日志只记 `runId`、`accountIdHash`、状态、时长、token 数、错误码。
- 事件日志属 run 数据（含正文），按账号隔离、按保留期清理；目录权限收紧。
- 任何日志/错误信息不得含完整 token；最多记录前 8 位 + 长度。

---

## 8. 兼容与版本

- `v` 字段标识协议版本；**字段只增不改、错误码只增不删**。
- 移除字段/改语义 = 升 `v`，且必须双跑一个发布周期。
- 客户端必须容忍未知 `event` 类型与未知字段（前向兼容）。
- **v1 → v2 版本策略（AGT-124）**：v2 仅新增 `tool` 事件及 `phase`/`name`/`summary`/`durationMs`/`ok`/`cancelled` 字段，
  既有事件类型、字段与错误码完全不变；服务端新 run 的 `meta.v = 2`。
  v1 客户端必须按 §2.8 忽略未知事件类型，因此仍能正常拼接并显示文本答案，不崩溃。
  `v` 是能力标识而非硬闸：客户端不得因未知或更高的 `v` 拒绝已经识别的 `meta`/`delta`/`done`/`error`；
  需要工具步骤的客户端识别 `tool`，不需要的忽略即可。

---

## 9. 验收测试矩阵

**服务端（T1/T2，可自动）**

1. 3 个 delta → 3 个事件，`seq` 连续，`answer == concat(delta)`。
2. 终态唯一：`done` 只出现一次；`done` 之后无事件。
3. 心跳不占 `seq`，客户端解析器不把 `: ping` 当事件。
4. `Last-Event-ID: k` 重放从 k+1 开始，无重复文本。
5. `since` 超过 `lastEventSeq` → 空重放，不报错。
6. 他人 run → 404；路径穿越 `../` 被拒。
7. `prompt` 超长 / 空 / 非法 UTF-8 → 400 `INVALID_REQUEST`。
8. 并发第二个 ask → 429；超额 → 402。
9. 断连 5s 重连 → 文本不重不漏；断连 31s → `cancelled`。
10. 事件日志超 2MB → 旧事件被裁剪，`EVENTS_EXPIRED` 生效。
11. 带检索的 run：`tool` 的 `started` 先于对应 `finished`，`seq` 连续，`delta` 拼接结果不受 `tool` 影响。
12. `tool` 摘要不含查询串、URL 路径/查询、页面全文、工具参数或凭据，只含域名/数量等摘要。
13. 取消带进行中 `tool` 的 run：先收到 `finished{ok:false,cancelled:true,summary:"已取消"}`，再收到 `error{code:"CANCELLED"}`。
14. v1 客户端逻辑（只识别 `meta`/`delta`/`done`/`error`）忽略 `tool` 后仍得到完整文本与终态。

**传输（手工，必须做）**

11. `curl -N` 观察：首帧 1–3s 内到达，后续持续；不是最后一次吐出。
12. 逐帧核对网关和站点反代的转发。华为站点走[宝塔 Nginx](../../deploy/huawei-dev.md)，独立 Caddy 环境另验 `flush_interval -1`。
13. 全程无 `Content-Encoding`。

**手机（真机）**

14. 首字上屏 ≤3s（p50）；无"整段突然出现"。
15. 飞行模式 10s 恢复：不重复、不丢字。
16. 主动取消：`status=cancelled`，网关无残留连接。

---

## 10. 被否决的选项

| 选项 | 否决理由 |
| --- | --- |
| `POST /v1/ask` 直接内联吐 SSE | 断线无法续传，重连只能重问（二次计费）；创建与长连接的超时口径混在一起 |
| 纯轮询（无 SSE） | 首字延迟与请求量都不可接受；且现有 `events.jsonl` + seq 已足以支撑 SSE |
| WebSocket | 需要新增连接管理与鉴权面；SSE 足够，且手机端已有 XHR SSE 实现 |
| 客户端自带模型 key | 违背"手机不持有 provider 密钥"，且无法计费与审计 |
| 把最终答案切块伪装流式 | 直接违反"禁止假流式" |

---

## 11. 相关实现与确认范围

- 单轮请求只传本次问题。历史由[会话服务](../../src/api/conversation-service.mjs)管理，模型选择见[模型注册表](model-registry-v1.md)。
- [事件存储](../../src/ask/store.mjs)负责按运行裁剪事件。上文的参数为代码或协议边界，站点告警、实际部署参数与真实计费需单独核实。
