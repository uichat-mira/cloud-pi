# AGT-038 真实 Guanlan MCP 接入（Pi SDK 原生 MCP Extension）

本卡把 Cloud Pi 的运行时从「P0 的本地 fixture 桥」推进到**真实 Guanlan MCP 服务**：真实
Cloud Auth 签发的服务令牌、真实 `https://…workers.dev/mcp` 端点、真实 `tools/list` 与
`tools/call`。Issue：[#25](https://github.com/uichat-mira/cloud-pi/issues/25)。

## 1. 结论

| 项 | 状态 |
| --- | --- |
| Pi SDK 原生 MCP Extension（非自写 JSON-RPC、非 stdio） | ✅ 已验证（真实端点） |
| 真实 `tools/list` → 模型可见工具 | ✅ `mcp__guanlan__guanlan_whoami`、`mcp__guanlan__guanlan_news_recent` |
| 真实只读调用（whoami + news_recent） | ✅ 一次真实模型运行内完成 |
| 令牌现签现用（TTL 300s）+ 每次请求 re-read | ✅ 单测覆盖「单次运行跨 TTL」并用可注入时钟验证 |
| 令牌不进日志/提示/工具参数/run 记录 | ✅ 日志只有 `tokenFingerprint`(sha256[:12])/`exp`/`kid`；单测断言序列化后不含令牌 |
| 缺失/过期/错 audience/伪造签名 | ✅ 四种负例均 fail-closed，无伪造成功 |
| 工具调用可追溯（名字/参数摘要/结果摘要/耗时） | ✅ 在 run 记录的 `toolCalls` 中 |
| 写工具（`guanlan_news_decide`） | ⚠️ 只读默认隐藏；`GUANLAN_MCP_ALLOW_WRITE=1` 才暴露。CAS 语义（stale version → 逐字报错；重读后成功）用本地真实 MCP 服务集成测试覆盖，**未**在真实账本上执行写 |

## 2. 实现

新增 `src/mcp/guanlan.mjs`，一个绑定对象：

- **注册**：`pi.registerMcpServer("guanlan", entry)`（与 P0 相同的路径），`entry` 只含 `url`、
  `exposure: "direct"`、`toolExposure`、`timeout`、`description`，**不含令牌**。
- **扩展**：`createMcpExtension({ loadConfig, createTransport, logPath, startupWaitMs })`。
  `loadConfig` 固定返回空列表，运行期不接受仓库里的 `mcp.json`：端点与能力只由进程环境决定。
- **传输**：`StreamableHttpTransport`（SDK 自带），`openGetStream: false`；每次 HTTP 请求在
  `authorizedFetch` 里现取令牌并写入 `Authorization`。
- **最小暴露**：`toolExposure` 默认 `"*": "hidden"`，只把本卡的两个读工具设为 `direct`。运行期
  `allowedTools` 是精确名，`exposedTools` 是 `mcp__guanlan__*`（MCP 工具在扩展连接后才注册，
  会话白名单必须是模式；究竟哪些工具能出现仍由 `toolExposure` 决定）。
- **接线（仅 owner 研究运行）**：`src/research/runtime/agt-027.mjs` 只有在 `GUANLAN_MCP_URL` 非空、
  运行 `metadata.purpose === "research"`、且 `metadata.accountId` 等于非空
  `CLOUD_AGENT_OWNER_ACCOUNT_ID` 时才加载绑定（动态 import，未启用时不依赖该模块），并在
  `createAgentRuntime({ extensionFactories, allowedTools, exposedTools })` 注入。Ask/对话、
  无受信账号的请求、其他账号，以及未配置 `CLOUD_AGENT_OWNER_ACCOUNT_ID` 的部署都 fail closed
  （完全不装载 Guanlan，其余研究工具与执行不受影响）。受信账号只由服务端链路传递：调度器把
  持久化 schedule 的 owner 账号（含 legacy `defaultAccountId`）写入 research deps，执行器放入
  runtime metadata；`src/app.mjs` 与 `src/research/port.mjs` 把应用 env 传给适配器；
  `scripts/research.mjs` 与维护者脚本作为受信本地入口传递 owner。

## 3. 令牌

- **现签现用**：令牌由 Cloud Auth 的非生产实例按需签发，TTL 300s，写入权限 600 的文件；
  绑定只读文件，不落任何副本。
- **每次请求前 re-read**：`createGuanlanTokenProvider` 用 `mtime:size` 作为文件指纹，指纹不变则复用
  内存副本（不做每请求 IO），指纹变化立刻重读。**缓存命中也会重新校验 `exp`**，过期即抛错——
  否则单次运行超过 TTL 时会继续使用旧令牌。
- **本地校验**：`iss` 不作信任依据；客户端只做「能用/不能用」的判定——`exp`（含 30s 提前量）、
  `aud === mira:cloud-guanlan`（可配 `GUANLAN_MCP_AUDIENCE`）、`scope` 含 `guanlan.read`。签名验证
  仍是服务端职责，伪造签名会在服务端 401（见 §4 负例）。
- **fail-closed**：缺失/不可读/过期/错 audience/缺 scope → `mcp_credential_unavailable`；
  配置问题 → `guanlan_mcp_config_error`；服务端 401 或传输失败且本次没有任何成功 MCP 调用 →
  `mcp_server_unavailable`（研究端口在 `runtime.run` 之后判定，未启用 Guanlan 时不影响既有行为）。
  任何一条都**不会**回退到 fixture、不会静默跳过工具、不会用旧令牌重试。
- **日志投影**：只记 `tokenFingerprint`（sha256 前 12 位）、`exp`、`kid`、`scope`。单测断言日志
  序列化后不含令牌原文、不含 `Bearer`、不含 JWT 载荷段。

## 4. 证据

真实端点：`https://cloud-guanlan-gln014-3c872be6.dangjingtao.workers.dev/mcp`；
JWKS 由 Cloudflare Pages 静态发布（`kid=gln013-t23-1`）；出网经 `GUANLAN_MCP_PROXY` 显式代理。

### 4.1 真实短链路（真实模型 + 真实 MCP，一次令牌生命周期内）

```text
initialize → 200  (serverInfo cloud-guanlan 0.1.0-gln-004)
tools/list → 200  → 声明 mcp__guanlan__guanlan_whoami / mcp__guanlan__guanlan_news_recent
guanlan_whoami        args {}          → {"accountId":"<uuid>","consumerId":"<uuid>","scopes":["guanlan.read"]}  419ms
guanlan_news_recent   args {"limit":2} → "0 item(s) … No news items match this authorized query."            1126ms
run: status=succeeded  durationMs=9926  usage{input:596,output:364}
日志：{"event":"guanlan_mcp_credential","tokenFingerprint":"fee3818053f8","exp":1793732286,"kid":"gln013-t23-1","scope":"guanlan.read"}
```

`accountId === consumerId`（`consumerEqualsAccount: true`），与 guanlan-dev 的真实令牌自测一致。
`news_recent` 返回 0 条是**真实结果**（默认未读+pending 过滤下该账户无条目），模型如实报告"没有可
报告的条目"，未编造。

### 4.2 负例（都跑在真实端点上）

| 模式 | 触发 | 结果 |
| --- | --- | --- |
| 令牌过期 | 本地构造 `exp` 已过期的 JWT | 预检即拒绝：`mcp_credential_unavailable: token is expired…`，**未调用模型** |
| audience 不符 | 绑定要求 `mira:cloud-shiyan`，令牌 `aud=mira:cloud-guanlan` | 客户端拒绝：`token audience "mira:cloud-guanlan" is not mira:cloud-shiyan` |
| 伪造签名 | 本地 JWT（claims 正确、签名伪造） | 真实服务端 **401**；零工具调用；按产品规则判 `mcp_server_unavailable`，不产生"查询成功" |
| 离线：未授权工具 | 本地 MCP 服务额外声明 `guanlan_internal_debug` | 该工具保持 hidden，模型看不到 |

> 说明：`--audience=mira:shiyan` 的签名令牌本机已过期（Cloud Auth 也拒绝对该 audience 现签），
> 因此「别的服务签发的真令牌」用「绑定 audience 不符」等价覆盖，并在证据里如实标注。

## 5. 运维手册

- **谁签**：Cloud Auth 非生产实例（`POST /v1/service-credentials`，服务身份 `aud=mira:cloud-guanlan`）。
  Cloud Pi 不自造令牌、不自建账号/权限体系。
- **怎么签**：`node "%TEMP%\gln013-t23\mint.mjs" "%TEMP%\gln013-t23" guanlan.read [guanlan.write]`，
  只打印 `aud/scope/ttl/exp/kid/consumer_eq_sub/sha256_12`，令牌写入 `token-for-t10.txt`（TTL 300s）。
  运行侧把该文件路径给 `GUANLAN_MCP_TOKEN_FILE`；本项目只用副本 `t9-token.txt`，避免与其它任务抢同一文件。
- **过期怎么办**：重跑签发命令即可——绑定按文件指纹自动重读，不需要重启进程。签不出来（会话过期 →
  401）时，运行会以 `mcp_credential_unavailable` 失败，不会静默降级。
- **环境变量**：`GUANLAN_MCP_URL`（启用时必填，https）、`GUANLAN_MCP_TOKEN_FILE` 或
  `GUANLAN_MCP_TOKEN`（二选一）、`GUANLAN_MCP_AUDIENCE`、`GUANLAN_MCP_TIMEOUT_SEC`、
  `GUANLAN_MCP_ALLOW_WRITE`、`GUANLAN_MCP_PROXY`（显式出网代理；**不**继承
  `RESEARCH_HTTPS_PROXY`）。`CLOUD_AGENT_OWNER_ACCOUNT_ID` 必须配置且非空，且仅等于该账号的
  owner 研究运行会装载 Guanlan；未配置或为空时即使设置了 `GUANLAN_MCP_URL` 也禁用 Guanlan。
- **排障顺序**：`401` → 先看令牌是否过期（重签），再确认 Worker 的 JWKS 变量指向当前发布地址；
  `503` → Worker 变量非法（如 issuer 非 https），不是令牌问题；`UND_ERR_CONNECT_TIMEOUT` → 出网路径，
  检查 `GUANLAN_MCP_PROXY`。

## 6. 未覆盖与风险

1. **写工具未在真实账本上验收**：`guanlan_news_decide` 默认隐藏，`GUANLAN_MCP_ALLOW_WRITE=1` 才暴露；
   CAS 的"旧版本被拒 → 重读 → 成功"链路用本地真实 MCP 服务集成测试覆盖（逐字 `version_conflict`），
   但没有对生产账本执行写（Issue #25 的非目标，且真实授权查询当前 0 条，无可选目标）。
2. **真实长 run 跨 TTL**：用可注入时钟的单测覆盖，没有在真实网关上跑几分钟去"顺便验证"（避免把
   TTL 失败与网络失败混在一起）。
3. **runId 形态**：合并 `dev`（含 t7 统一入口）后实测为 run-store 形态 `r-20261103T190201-1a7caf`；
   本次证据即用该 id。
4. **`dev` 上两条 Windows-only 既有失败**（`resolveRunsRoot` 的 POSIX 路径、`REPO_ROOT` 跨盘
   `relative`）与本卡无关，修复在另一分支；Linux CI 不受影响。
5. **模型在无工具时会输出伪工具标记**（如 `||DSML|| invoke bash`）：本卡用 `mcp_server_unavailable`
   把这种运行判为失败；t33 起通道出口会把它替换成一句人话并把该轮记为失败（见 §6.5(3)）。
   但"模型自己编造工具调用文本"属于模型行为，长期仍需在提示词/供应商层面收敛。

## 6.5 复审修复（t33）

独立复审在真实链路上复现了三类问题；三项都在**不改变对外契约**的前提下修复（只做加法与语义修正）。

### (1) `Next cursor` 编码泄漏（隐私）

- **改前**：`guanlan_news_recent` 返回 `Next cursor: base64url({"v":1,"a":"<account uuid>","c":"<consumer uuid>"})`。
  运行时只对工具结果做 `redactSecrets()`，证据脚本只对**明文** UUID 做 `<uuid>` 掩码。base64url 字符串
  原样进入 `run.toolCalls[].resultPreview` 与证据文件，**可逆**还原出 account/consumer UUID。
- **改后**：新增 `src/redaction.mjs#redactOpaqueHandles()`，做**结构化**判定而不是加一条 base64 正则：
  逐 token 解码 → 必须是 JSON 对象且其中含 UUID → 才判为句柄；命中后**丢弃载荷**，只留
  `<handle len=<原长度> sha=<token 的 sha256 前 8 位>>`。长度保留"有没有游标"的可观测性，摘要保留
  两次观测可关联，但都不可逆。明文 UUID 走 `id:<sha8>`。接线点：`src/runtime.mjs`
  （`inputSummary` / `resultPreview` / `text` 三处）、`scripts/agt-038/live-mcp.mjs`（证据与 MCP 日志尾部）。
  非句柄文本（普通中文、数字、无 UUID 的 base64）原样保留。
- **测试**：`tests/agt-038-t33-verify.test.mjs` 用含两个真 UUID 的 `Next cursor` 断言：输出里既不含原
  UUID、也不含可解码回 UUID 的字符串，且保留 `Next cursor:` 前缀与摘要形态；另断言摘要稳定、不同句柄
  不碰撞、无 UUID 的 base64 不被误伤。

### (2) fail-closed 运行仍显示成功（一致性）

- **改前**：Guanlan 判定（`mcp_server_unavailable`）发生在 `runtime.run()` **返回之后**，抛出的错误被
  研究执行器捕获记入 `errors`，但 `record.runtime.status` 仍取 `runtimeResult.status === "succeeded"`，
  管理 API 与 Trace 会呈现"成功 + 附一条错误"。
- **改后**：`src/research/runtime/agt-027.mjs` 在 fail-closed 时把已完成的 record 以
  `status:"failed"` 挂在 `error.runRecord` 上抛出；`src/research/execute.mjs` 捕获后用它构造
  `runtimeResult`（`status: RUN_STATUS.FAILED`），于是 `resolveRunStatus` 判 `failed`，
  `record.runtime.status` 也是 `failed`。新增错误码 `ERROR_CODE.MCP_SERVER_UNAVAILABLE`
  （`mcp_server_unavailable`），不再退化成 `model_error`。
- **测试**：`tests/research-execute.test.mjs` 的 "fail-closed MCP verdict after the run → persisted as
  failed, not succeeded"：端口返回 `status:"succeeded"` 的 record 并抛 fail-closed 错误后，落盘的
  `run.json`（即 `GET /v1/runs/<id>` 的数据源）为 `failed`，`runtime.status === "failed"`，
  `statusHistory` 末项为 `failed`，错误码可查。

### (3) 通道出口不得投递伪工具文本

- **改前**：模型无法调用工具时会写出 `<||DSML|| invoke …>` 之类的文本，WeCom/Feishu 通道原样发给用户。
- **改后**：`src/redaction.mjs#sanitizeModelReply()` 在**通道出口**判定并替换成一句人话
  （"这一轮我没能拿到可用的工具结果，所以先不给结论。…"），并把该轮 outcome 记为
  `action:"failed"`, `reason:"pseudo_tool_text"`, `status:"failed"`，使 run 记录与实际投递一致。
- **测试**：通道测试断言用户收到的就是那句人话（不含 `DSML`），同时 outcome 为失败并带 `runId`。

### (4) `live-mcp.mjs` 参数校验

- **改前**：只解析 `--mode=x`，`--mode expired`（空格）被静默丢弃 → 实际以 `happy` 运行，
  负例会被"验证通过"。
- **改后**：只接受 `--mode=<value>`；出现位置参数或未知 mode 时输出 `phase:"usage"` 的 JSON 并以
  **exit 2** 退出，不连接、不调模型。
- **测试**：`--mode expired` 与 `--mode=nonsense` 都断言 exit 2 且 reason 分别为
  `unexpected_positional` / `unknown_mode`。

### (5) probe 负例诊断码

- **改前**：连接失败只有 `error.code`（`mcp_http_error` / 超时），401 与网络不可达难以区分。
- **改后**：`scripts/agt-038/probe-mcp.mjs` 记录 HTTP 观测序列，失败时附
  `error.diagnostic = { httpStatus, transportCode, attempts }`，成功时附缺失工具清单。

## 7. 验证命令

```bash
npm test                     # 全仓 669/669（本卡新增 6 条：3 句柄脱敏 + 1 伪工具 + 2 参数校验）
npm run test:mcp             # 仅 AGT-038：26/26
npm run mcp:probe            # 真实端点：连接 + tools/list（不调模型）
npm run mcp:live             # 真实模型 + 真实 MCP：--mode=happy|expired|forged|audience-mismatch
```

`mcp:live` 需要 `GUANLAN_MCP_URL`、`GUANLAN_MCP_TOKEN_FILE`（或 `GUANLAN_MCP_TOKEN`）、
`GUANLAN_MCP_PROXY`（如需代理）与模型环境变量；证据只输出指纹与脱敏投影，uuid 一律 `<uuid>`。
