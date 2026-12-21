# AGT-166 · Ask 对话工具预算与耗尽失败语义

> Issue：[uichat-mira/cloud-pi#157](https://github.com/uichat-mira/cloud-pi/issues/157)
>
> 状态：已在本地实现并通过确定性自动化验证；生产部署与真实对话抽检由维护者完成。

## 背景

线上「分析今年冬天天气，并生成 500 字左右 docx」会话中，模型先执行 7 次检索工具，随后第 8 次调用 `workspace_write` / `research_read_page` / `office_create_docx` 时被运行级 `maxToolCalls` 拦截。原实现存在两个问题：

1. Ask 工具型运行的 `limits.maxToolCalls` 只有 7，合理的「检索 + 写文件/生成办公文档」链路必然触顶。
2. 运行级预算拦截会 `terminate` agent 循环，但 `buildRunRecord` 仍把这种情况记为 `succeeded`；Ask 服务随后发出 SSE `done` + 空 `answer`，前端表现为空白气泡。

## 当前行为

- `ASK_RUNTIME_LIMITS.maxTurnsWithTools = 16`，工具型 Ask 运行同时使用 `maxTurns=16`、`maxToolCalls=16`；纯文本 ask 仍为 `maxTurnsPlain=1`。
- 检索工具包装层 `research_*` 的每轮预算保持 `maxSearches=4`、`maxPages=4`、`maxToolCalls=6` 不变；超限仍向模型返回可见的拒绝结果，提示基于已有证据回答。
- 运行级工具预算触顶时：
  - `src/runtime.mjs` 的 guard 记录 `budgetExhausted`，run record 状态为 `failed`，`error.code="tool_budget_exhausted"`，`error.message="工具调用次数已达上限，请简化请求后重试"`；
  - 已产生的部分 assistant 正文保留在 run record `text` 中；
  - `src/ask/runtime.mjs` 把 runtime/port 的失败错误码传递到 Ask 服务；
  - `src/api/ask-service.mjs` 把 `tool_budget_exhausted` 映射为终态 `status="error"`、`finishReason="error"`、SSE `error` 事件 `code="TOOL_BUDGET_EXHAUSTED"`，`answer` 保留已生成的部分正文；
  - Web 客户端沿用既有 SSE `error` 展示链路，将 `TOOL_BUDGET_EXHAUSTED` 显示为「工具调用次数已达上限」，并提示「请简化请求后重试」。
- `tool_not_granted`、取消、超时、输出 token 上限与工具白名单行为不变；运行级预算仍会终止循环，不会无限执行。

## 验证

- `tests/agt-123-conversation-research.test.mjs`：Ask 工具型预算断言为 16，纯文本仍为 1。
- `tests/agt-166-ask-tool-budget.test.mjs`：
  - 6 次 `research_web_search` 后继续执行 `workspace_write` 与 `office_create_docx`，总调用数 8 ≤ 16，run 成功；
  - 真实 Pi runtime + faux provider 下预算触顶返回 `failed/tool_budget_exhausted`，保留部分正文；
  - Ask HTTP/SSE 流返回 `TOOL_BUDGET_EXHAUSTED` error 事件，不发送 `done`，`GET /v1/ask/:runId` 返回 `status=error` 与部分 `answer`。
- `tests/agt-027-runtime.test.mjs`：运行级工具预算拦截仍拒绝执行超限调用，并断言 run 不再记为成功。
- `tests/agt-119-web-client.test.mjs`：新增 SSE 错误码的前端中文提示映射断言。
- `npm ci --no-audit --no-fund && npm test`。

## 已知限制

- 预算提升会增加单轮最长耗时与 token 消耗上限；运行级 16 次与检索每轮 6 次共同提供有界上限。
- 部署后的真实模型抽检（如「分析今年冬天天气，并生成 500 字左右 docx」）不在此本地验证范围内。
