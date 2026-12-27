# 烤派移动对话接入与兼容演练

[AGT-210 · #164](https://github.com/uichat-mira/cloud-pi/issues/164) · 2026-12-27

**保留当前清单修订 3 和 `http/1`。** 两版手机都能使用现有服务。直接切换成 `conversation/1` 会使旧版手机找不到服务，已有账号还会遇到重新授权。两个新声明仅供隔离验证。本次不发布，也不修改登记、免登核准或账号授权。

## 手机和提供方共用的样例

- [services.json](../../tests/fixtures/mobile-conversation/services.json) 提供三个独立的服务声明。一次只选一个放入清单，禁止将三个同标识服务一起登记。`legacy` 由当前公开声明生成，域名用 `https://pi.example.test`。另两项沿用同一实例的 `serviceId=conversation`、`resource=<origin>/v1`、目标和权限。
- [wire.json](../../tests/fixtures/mobile-conversation/wire.json) 收录回环 HTTP 实例的合成会话。每项含方法、路径、请求体或上传字段、状态码和响应。流式响应拆为 `events` 数组，省略时间等非必要元数据和账号摘要。没有请求头或凭证。回放示例可以直接读固定 ID，向服务请求时用本次返回的 ID。
- [服务端回归](../../tests/agt-210-mobile-conversation.test.mjs) 使用真实 HTTP 路由、短票验签、会话存储与事件流，复用现有的模型替身和附件夹具。使用仓库要求的 Node 版本，在仓库根目录运行以下命令。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node --test --test-timeout=60000 tests/agt-210-mobile-conversation.test.mjs
```

手机可在自己的测试目录直接使用这两份文件。将单个声明加上 `appId=app-agt210`、`projectId=cloud-pi`、`appName=烤派`、正整数 `revision` 和 `manifestRevision` 后放进目录响应的 `agents`。用实际客户端目录解析器和会话运行时测试，只替换登录、签票和传输边界。新协议的名称和服务编号分别匹配，此处沿用相同名称以保持存量绑定。

## 一轮对话怎样恢复

1. 用 `create`、`createSecond` 建两条会话。通过 `list` 与 `thread` 选择第一条。发送 `send` 的正文和客户端请求号，服务返回 202。保留 `runId` 与 `eventsUrl`。
2. 向该实例的事件路径 POST `{"since":0}`。按 SSE 的 `id`、`event`、JSON `data` 和空行还原各帧。`data.seq` 与事件号相同，心跳不占号。读到第 2 帧「山」后断开，按 `resume` 携带新短票和 `since=2` 续接，只收到第 3 帧「海」和第 4 帧 `done`。不重新提交消息。默认断流宽限 30 秒，事件过期可查 `terminal`。
3. 先查 `secondHistory`，应为空。切回第一条查 `history`，能读到用户和助理的两条消息。空白正文按 `invalid` 返回 400。
4. 有附件能力时，用 `upload` 指定的 multipart 字段上传文件，再用返回的附件编号执行 `sendImage`。运行期间按 `cancel` 停止，返回 202。流以 `error / CANCELLED` 收尾，`cancelled` 查询结果为 `cancelled`。不要再等 `done`。

`/v1/ask/:runId`、其事件和停止接口属于这轮对话，均使用对话短票。对外 MCP 的 `ask`、`ask_status` 使用独立的 `/mcp` 资源和 `ask.read` 权限。两种服务票不能互换。同一账号的底层运行记录使用既有存储。烤派内部消费工具、Web 与 IM 展示不受此次手机适配约束。

## 协议与限额

| 项目 | 本次验证的行为 |
| --- | --- |
| 版本 | 清单格式 1、实际清单修订 3、业务协议版本 1、事件 meta 的 v=2 各自独立。授权修订由 Mira ID 返回。 |
| 模型 | 新声明需同时列出 GET 模型列表和 PATCH 会话。样例为 `models` 与 `chooseModel`。 |
| 记忆 | 新声明需同时列出 GET 记忆列表和 DELETE 记忆项。样例 `memory` 返回空列表。 |
| 上传 | 新声明单独列出 POST 会话附件。单文件 8 MiB，文本 2 MiB，每条最多 6 个附件，其中最多 4 张图片、图片合计 16 MiB。 |
| 文本 | 标题上限 80 个 UTF-16 码元且不超过 240 个 UTF-8 字节。消息上限 32,768 个码元且不超过 128 KiB。经过 [Owner Gateway](../../src/api/owner-gateway.mjs) 的会话消息 JSON 整包另限 16 KiB，含字段名和转义开销。客户端请求号最多 128 个码元。 |
| 分页 | 会话、消息、记忆每页分别最多 50、100、200 条。 |

限额以 [conversation-service](../../src/api/conversation-service.mjs) 和 [attachments](../../src/conversation/attachments.mjs) 为准。旧合同通过手机随包的兼容适配器开放模型、记忆与附件。若未来迁移，直接复制旧声明的端点列表会遗漏模型切换和附件上传。

## 兼容实测

烤派基线 `8078400`。手机对比 [合并前 c0366eb](https://github.com/uichat-mira/mira-mobile/commit/c0366eb8657b62a8c2fd85cb0b1982e5514a3c2c) 与 [合并后 085d799](https://github.com/uichat-mira/mira-mobile/commit/085d799148f34d7ae38b8f6818ca351192df9dbb)。在 Node 中加载这两个提交的真实目录解析器、凭证代理、会话运行时与 SSE 解码器，将测试域名映射到同一临时 HTTP 实例。下表为收发、两线程切换与历史恢复一轮的计数，顺序为取票次数 / 普通 HTTP 请求 / SSE 连接。

| 单个目录声明 | 旧客户端 | 新客户端 |
| --- | --- | --- |
| legacy · http + http/1 | 通过，8 / 8 / 1 | 通过，9 / 9 / 1 |
| native · agent + conversation/1 | 不收录，0 / 0 / 0 | 通过，9 / 9 / 1 |
| dialogOnly · agent + conversation/1，只声明对话 | 不收录，0 / 0 / 0 | 通过，9 / 9 / 1 |

每组读取目录一次。首个通过组合没有先前历史，后续通过组合各多读一次上组历史。只对话场景的模型、记忆、附件和 MCP 请求均为零。两个客户端另用同一份 wire 样例验证断流续接。旧版 legacy 和新版 dialogOnly 还分别对接回环服务验证一次断流、一次主动停止，游标均为 0 → 2，第一轮仅提交一次，第二轮收到一次停止请求。

旧包按固定服务编号与协议名筛选，缺少新版的严格版本、端点检查。表中仅列实测组合。新版遇到不支持的协议或版本、错误资源或端点时不取票。旧的本机线程键缺少账号与服务归属时，从选定应用重新打开云端历史。

## 授权差异与回退演练

使用临时 SQLite、合成账号和测试签名密钥。Mira ID 工作副本 `4c71151` 的 API 源码、迁移、测试辅助代码、合约源码及锁文件与 [生产提交 ec8e8d6](https://github.com/uichat-mira/cloud-auth/commit/ec8e8d69d0e2617a676287ec1a2af5ed1ea4989b) 逐项比较一致。测试直接写入临时实例清单，通过 Mira ID 的目录、OAuth 授权码与 PKCE、签票和 JWKS 接口验证授权。烤派使用这些票访问同一临时实例。未经过生产登记、浏览器交互、真实模型、手机安装包或公网网关。

| 临时清单 | 核准和授权结果 | 业务复核 |
| --- | --- | --- |
| 3，现行 HTTP | 核准的新账号首次读目录，授权数 0 → 1，再读仍为 1。对话取票 200，ask 404。另一个经 OAuth 授权的账号有两个服务，修订均为 1。 | 双授权账号完成一轮对话，保存线程。 |
| 4，候选新协议 | 保留旧核准时新账号获得 0 项。单独核准新协议后，新账号只有对话授权。既有双授权账号的两个服务取票均返回 409，包括声明未改的 ask。更换核准没有改写旧授权。 | 正式重新同意并换票后，授权修订为 2，两服务均可调用，原线程仍有两条消息。 |
| 5，回退到原合同 | 按更高修订恢复旧声明和原核准。上一修订的两个授权仍返回 409，重新授权后修订为 3。 | 两服务均可调用，原消息仍在。 |

三轮均用对话票访问 MCP、用 MCP 票访问会话列表，均返回 401。正确的 MCP 票可执行 `tools/call ask`，旧会话登录回归见 [AGT-109](../../tests/agt-109-mcp-server.test.mjs)。单独撤销的账号无法取新票，后续目录刷新和演练没有复活旧授权。已签发的离线票仍按原有效期校验。

后续若决定迁移，需先覆盖旧客户端，逐实例核准、安排账号重授并核对未改服务。收到 409 时刷新目录并复核，避免自动重放写操作。回退也须使用更高的清单修订。真实双实例与同包验收由 [#503](https://github.com/uichat-mira/mira-mobile/issues/503) 承接。
