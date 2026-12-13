# Contract: cloud-pi Multi-Model Registry v1 (AGT-126 / AGT-135)

> 状态：**v1 本地实现**。服务端多模型注册表、`GET /v1/models`、会话级模型选择，以及
> 仅维护者可见的模型管理 API（持久化 + 热生效）已实现；
> 真实双模型线上对话证据依赖服务端实际配置的 provider 密钥，不在本仓库的自动测试中断言。
>
> 归属：cloud-pi。普通会话客户端（mobile / Web）**不持有** provider 密钥，也不能提交 base URL
> 或任意 provider 参数；只有维护者的模型管理写接口可以提交这些配置，且永不读回。

## 1. 目标

- 一个进程可配置多个 provider/model。
- 账号可以从**服务端已启用**的模型集合中选择，并在会话维度记录和切换。
- 密钥只来自服务端环境或服务端配置文件；任何响应、日志、事件和 run 记录都不含 key / base URL。
- 每个 run 的 `meta.model` 与 ask run 记录的 `model` 可追溯，usage 可按模型统计。

## 2. 配置来源与持久化

启动时按以下顺序读取，命中即停止：

| 顺序 | 来源 | 含义 |
| --- | --- | --- |
| 1 | `<STATE_DIR>/models.json` | 管理 API 写入的运行期注册表，唯一事实来源；文件权限 `0600`，原子替换 |
| 2 | `CLOUD_PI_MODELS_FILE` | 指向同样 JSON 文档的服务端文件路径 |
| 3 | `CLOUD_PI_MODELS` | 内联 JSON（兼容旧部署） |
| 4 | 旧单模型变量 | 从 `CLOUD_PI_MODEL_BASE_URL/API_KEY/ID/API/PROVIDER_ID/CONTEXT_WINDOW/MAX_OUTPUT_TOKENS` 合成单个默认模型 |

`models.json` 一旦存在，后续重启不再被环境变量覆盖。文件损坏、不可读、JSON
非法或字段非法时进程**拒绝启动**，`ConfigError.fields` 给出字段级位置（例如
`models[0].baseUrl`），不会静默回退到其他来源或默认模型。

管理写操作先把候选文档完整校验、构建 pi-ai provider，再以同目录临时文件
`rename` 原子替换 `models.json`（`0600`）。写盘失败时内存注册表不变。成功后
内存中的注册表立即替换，后续建会话/发消息无需重启。

### 2.1 条目字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `modelId` | 是 | 对外公开、会话选择使用的唯一 id（也作为上游默认模型 id） |
| `id` | 否 | 当同一上游 `modelId` 出现在多个 provider 时，用作对外唯一 id；默认 `modelId` |
| `name` | 否 | 展示名称，默认 `modelId` |
| `provider` | 是 | provider 分组名；同一 provider 的条目必须共享 `baseUrl`、`api` 和一个 key |
| `modelId` | 是 | 上游模型 id |
| `api` | 否 | 目前只支持 `openai-completions` |
| `baseUrl` | 是 | OpenAI-compatible base URL；禁止带凭据、query、fragment |
| `apiKey` | 二选一 | 仅放在服务端配置文件中的明文 key |
| `apiKeyEnv` | 二选一 | 保存 key 的环境变量名；推荐，避免 key 进入仓库文件 |
| `contextWindow` | 否 | 默认 131072 |
| `maxOutputTokens` | 否 | 默认 4096，且不得大于 `contextWindow` |
| `supportsVision` | 否 | 默认 `false`；为 `true` 时声明图片输入 |
| `enabled` | 否 | 默认 `true`；`false` 的模型不出现于 `/v1/models`，也不能被选择 |
| `default` | 否 | 最多一个启用条目可设 `true`；否则用第一个启用条目 |

`apiKeyEnv` 只保存环境变量名；管理 API 不会回显它。通过管理 API 新增/改密钥时
写入内联 `apiKey`，仍由服务端文件 `0600` 保护。

### 2.2 示例（不含真实密钥）

```json
{
  "defaultModelId": "chat-small",
  "models": [
    {
      "id": "chat-small",
      "name": "Chat Small",
      "provider": "primary",
      "modelId": "small-model",
      "api": "openai-completions",
      "baseUrl": "https://llm.example.internal/v1",
      "apiKeyEnv": "CLOUD_PI_PRIMARY_KEY",
      "contextWindow": 32768,
      "maxOutputTokens": 4096,
      "supportsVision": false,
      "enabled": true,
      "default": true
    },
    {
      "id": "chat-vision",
      "name": "Chat Vision",
      "provider": "primary",
      "modelId": "vision-model",
      "api": "openai-completions",
      "baseUrl": "https://llm.example.internal/v1",
      "apiKeyEnv": "CLOUD_PI_PRIMARY_KEY",
      "contextWindow": 131072,
      "maxOutputTokens": 8192,
      "supportsVision": true,
      "enabled": true
    },
    {
      "id": "chat-retired",
      "provider": "primary",
      "modelId": "retired-model",
      "baseUrl": "https://llm.example.internal/v1",
      "enabled": false
    }
  ]
}
```

`apiKeyEnv` 指向的环境变量由部署环境注入；仓库、`.env.example`、日志和测试 fixture 都不得包含真实 key。

## 3. 管理 API（仅维护者）

管理写操作复用既有 gateway 会话/短票身份，不新增权限体系：同源浏览器会话
（`mira` OAuth cookie + CSRF）或 Mira ID 实例短票。API 进程只比较已验证的
account id 与 `CLOUD_AGENT_OWNER_ACCOUNT_ID`；非维护者得到 `403`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/v1/models` | 已启用模型；普通会话读取，字段与 v1 相同 |
| `GET` | `/v1/models?includeDisabled=1` | 维护者列表：含停用模型与 `hasApiKey` |
| `POST` | `/v1/models` | 新增模型；成功 `201` |
| `PATCH` | `/v1/models/{id}` | 修改名称、provider/modelId、baseUrl、密钥、上下文/输出上限、启用状态、默认标记 |
| `DELETE` | `/v1/models/{id}` | 删除模型；成功 `204` |

管理列表字段仅：

```json
{
  "id": "chat-small",
  "name": "Chat Small",
  "provider": "primary",
  "modelId": "small-model",
  "contextWindow": 32768,
  "maxOutputTokens": 4096,
  "supportsVision": false,
  "enabled": true,
  "isDefault": true,
  "hasApiKey": true
}
```

任何读响应、SSE 事件、run 记录、日志和错误消息都不包含密钥、`apiKeyEnv` 名或
provider `baseUrl`。写请求的 `apiKey` 是只写字段，保存后只能看到
`hasApiKey: true`；PATCH 不传 `apiKey` 表示保留原密钥。

### 3.1 约束与错误

- `id` 仅允许 `[A-Za-z0-9._-]`，1–128 字符，作为 API 路径段。
- 重复 `id` → `409 conflict`。
- `baseUrl` 必须是 http/https，且不允许内嵌用户名/密码、query 或 fragment。
- `contextWindow` 范围 1024–10000000；`maxOutputTokens` 范围 1–1000000，且不得大于 `contextWindow`。
- 启用中的模型必须有密钥；新增/修改后字段非法 → `400 invalid_request`，错误体带 `fields`。
- 不能停用或删除当前默认模型；需要先 `PATCH /v1/models/{id}` 传 `{ "default": true }` 指定新的默认。
- 不能删除或停用最后一个启用模型。
- 删除被现有会话显式引用的模型 → `409 conflict`，先迁移会话模型。
- 模型停用后，已固定该模型的既有会话在下一次发送时返回 `403`，不会静默回落默认模型。

## 4. 首次接入

1. 在服务端准备模型 JSON（可放在只读配置文件或注入 `CLOUD_PI_MODELS`）。
2. 为每个实际启用的 provider 注入其 key 环境变量（如 `CLOUD_PI_PRIMARY_KEY`）。
3. 启动进程；启动期只解析与注册模型，不连接所有 provider。模型实例在第一次实际使用时按需组装。
4. 用有效实例短票或同源浏览器会话调用 `GET /v1/models`，确认返回启用集合且不含密钥/地址。
5. 创建会话时传 `modelId`，或后续 `PATCH /v1/conversations/:conversationId` 切换；通过 `meta.model` 与 `GET /v1/ask/:runId` 的 `model` 字段核对。

## 5. 行为与错误

- 创建会话：`modelId` 可选；显式指定的 id 必须已启用。
- `PATCH /v1/conversations/:conversationId`：可同时更新 `title` 和 `modelId`；只影响后续 run。
- 未指定模型的既有会话继续使用实例默认模型；默认模型变化只影响尚未固定模型的会话。
- 不存在 `modelId` → `400 INVALID_REQUEST`。
- 已存在但 `enabled: false`，或会话曾选定的模型后来被禁用 → `403 FORBIDDEN`，**不静默回落默认模型**。
- 请求的 `maxOutputTokens` 超过所选模型上限 → `400 INVALID_REQUEST`；上下文裁剪按所选模型 `contextWindow` 收紧。
- 客户端永远不能上传 API Key、base URL、provider 参数或覆盖模型。

## 6. 数据与可观测性

- ask run 记录新增可选 `model`（公开 `modelId`），与 `usage` 一起允许按模型统计。
- `meta.model` 为该 run 实际使用的公开 `modelId`。
- 表内与响应中不出现 key、`apiKeyEnv` 名、base URL 或内部地址。
- 密钥不进入 run 记录、事件、普通日志或错误消息。

## 7. 非目标

- 不做按账号 BYOK（密钥托管/撤销另行建卡）。
- 不做自动路由或自动选模型。
- 不新增第二个模型客户端；注册表建在 `@earendil-works/pi-ai` 的 `createModels()` /
  `setProvider()` / `getModel()` 之上，运行仍复用既有 Pi 模型运行时。
