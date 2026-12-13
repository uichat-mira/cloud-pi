# Contract: cloud-pi Multi-Model Registry v1 (AGT-126)

> 状态：**v1 本地实现**。服务端多模型注册表、`GET /v1/models` 与会话级模型选择已实现；
> 真实双模型线上对话证据依赖服务端实际配置的 provider 密钥，不在本仓库的自动测试中断言。
>
> 归属：cloud-pi。客户端（mobile / Web）**不持有** provider 密钥，也不能提交 base URL 或任意 provider 参数。

## 1. 目标

- 一个进程可配置多个 provider/model。
- 账号可以从**服务端已启用**的模型集合中选择，并在会话维度记录和切换。
- 密钥只来自服务端环境或服务端配置文件；任何响应、日志、事件和 run 记录都不含 key / base URL。
- 每个 run 的 `meta.model` 与 ask run 记录的 `model` 可追溯，usage 可按模型统计。

## 2. 配置来源

二选一；同时存在时 `CLOUD_PI_MODELS` 优先。

| 变量 | 含义 |
| --- | --- |
| `CLOUD_PI_MODELS` | 内联 JSON：模型数组，或 `{ "models": [...], "defaultModelId": "..." }` |
| `CLOUD_PI_MODELS_FILE` | 指向同样 JSON 文档的服务端文件路径 |

既没有 `CLOUD_PI_MODELS` 也没有 `CLOUD_PI_MODELS_FILE` 时，从既有
`CLOUD_PI_MODEL_BASE_URL/API_KEY/ID/API/PROVIDER_ID/CONTEXT_WINDOW/MAX_OUTPUT_TOKENS`
合成单个默认模型，保持旧部署行为不变。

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

## 3. 首次接入

1. 在服务端准备模型 JSON（可放在只读配置文件或注入 `CLOUD_PI_MODELS`）。
2. 为每个实际启用的 provider 注入其 key 环境变量（如 `CLOUD_PI_PRIMARY_KEY`）。
3. 启动进程；启动期只解析与注册模型，不连接所有 provider。模型实例在第一次实际使用时按需组装。
4. 用有效实例短票或同源浏览器会话调用 `GET /v1/models`，确认返回启用集合且不含密钥/地址。
5. 创建会话时传 `modelId`，或后续 `PATCH /v1/conversations/:conversationId` 切换；通过 `meta.model` 与 `GET /v1/ask/:runId` 的 `model` 字段核对。

## 4. 行为与错误

- 创建会话：`modelId` 可选；显式指定的 id 必须已启用。
- `PATCH /v1/conversations/:conversationId`：可同时更新 `title` 和 `modelId`；只影响后续 run。
- 未指定模型的既有会话继续使用实例默认模型；默认模型变化只影响尚未固定模型的会话。
- 不存在 `modelId` → `400 INVALID_REQUEST`。
- 已存在但 `enabled: false`，或会话曾选定的模型后来被禁用 → `403 FORBIDDEN`，**不静默回落默认模型**。
- 请求的 `maxOutputTokens` 超过所选模型上限 → `400 INVALID_REQUEST`；上下文裁剪按所选模型 `contextWindow` 收紧。
- 客户端永远不能上传 API Key、base URL、provider 参数或覆盖模型。

## 5. 数据与可观测性

- ask run 记录新增可选 `model`（公开 `modelId`），与 `usage` 一起允许按模型统计。
- `meta.model` 为该 run 实际使用的公开 `modelId`。
- 表内与响应中不出现 key、`apiKeyEnv` 名、base URL 或内部地址。
- 密钥不进入 run 记录、事件、普通日志或错误消息。

## 6. 非目标

- 不做按账号 BYOK（密钥托管/撤销另行建卡）。
- 不做自动路由或自动选模型。
- 不新增第二个模型客户端；注册表建在 `@earendil-works/pi-ai` 的 `createModels()` /
  `setProvider()` / `getModel()` 之上，运行仍复用既有 Pi 模型运行时。
