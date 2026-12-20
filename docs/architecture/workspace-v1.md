# Contract: cloud-pi Per-Account Workspace v1

> 状态：**v1（AGT-131 本地实现与测试）**。本文只定义工作区存储与工具语义；
> 离线测试通过不代表生产审批界面、菜单入口或附件联动已完成。
> 归属：cloud-pi（云 Agent 运行时）。
>
> 实现位置：`src/workspace/store.mjs`、
> `src/conversation/workspace-tools.mjs`、`src/api/conversation-service.mjs`。
> 存储布局：`<CLOUD_AGENT_STATE_DIR>/workspaces/<accountId>/…`，
> 审计：`<CLOUD_AGENT_STATE_DIR>/workspace-audit/<accountId>/audit.jsonl`。

---

## 0. 边界

- 每个 `accountId` 拥有独立根目录；工具在构造时绑定账号，参数无法选择其他账号。
- **不提供** shell、命令执行、进程管理、跨账号共享、二进制编辑或图片处理。
- 工作区文件是用户数据；工具结果进入模型上下文，审计日志不进入。
- 办公文档（DOCX/PDF/PPTX/XLSX/XLSX 等）的解析、生成与下载由会话附件与
  `src/office/` 的 `office_*` 工具负责（见 `docs/engineering/agt-151-office-documents.md`），
  不改变本章工作区文本扩展名白名单、审批或配额语义，也不把生成文档写入全局工作区。

## 1. 路径规则

模型提供的路径必须是工作区相对路径：

- 拒绝绝对路径、`..`、反斜杠、NUL/控制字符和以 `.` 开头的隐藏段；
- 解析后必须位于当前账号根目录内；
- 路径链上任何符号链接一律拒绝；列举与搜索不跟随符号链接；
- 越界返回明确错误（`path_escape` / `symlink_rejected`），错误信息不包含主机绝对路径。

内部备份与审计使用隐藏路径或工作区外的目录，因此不会被列出、读取或搜索。

## 2. 工具

| 工具 | 参数 | 默认 | 说明 |
| --- | --- | --- | --- |
| `workspace_list` | `path?`, `limit?`, `cursor?` | 允许 | 列目录，隐藏隐藏项，分页 |
| `workspace_read` | `path` | 允许 | 读 UTF-8 文本；扩展名白名单、字节上限、二进制拒绝 |
| `workspace_write` | `path`, `content`, `overwrite?` | 需审批 | 原子写；覆盖必须 `overwrite=true` |
| `workspace_search` | `query?`, `name?`, `path?`, `limit?` | 允许 | 文件名 glob 和/或内容关键字；结果条数与返回字节有上限，超限带截断提示 |

文本扩展名：`.md`、`.txt`、`.json`、`.yaml`、`.yml`、`.csv`。

## 3. 审批

读、列、搜索默认允许。写与覆盖默认需要审批。服务端可配置：

- `autoApprove: true`；
- `autoApproveMaxBytes: N`：仅自动批准不超过 N 字节的写入；
- `approve({ accountId, path, bytes, overwrite, runId })`：返回布尔决定。

未配置任何策略时，写入返回 `approval_required`，不落盘。运行时环境变量
`CLOUD_AGENT_WORKSPACE_WRITE_AUTO_APPROVE_MAX_BYTES` 提供阈值配置；未设置时为 0。

## 4. 配额与审计

- 配额按账号可见内容计：总字节与文件数；超限拒绝并返回可读原因。
- 覆盖前保留最近一次隐藏备份 `.backup/<relative-path>`，不参与可见配额。
- 每次成功写入追加一条审计记录：
  `{ at, accountId, action: "write"|"overwrite", path, bytes, runId }`。
- 审计记录永远不包含文件正文；审计写失败会回滚内容并返回错误。

## 5. 已知缺口

- AGT-127 附件“保存到工作区”的显式入口尚未实现（Issue 允许后置）。
- 生产环境尚无交互式审批 UI；当前通过自动批准阈值或注入回调使用写入。
