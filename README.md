# 烤派 · Cloud Pi

[打开烤派](https://pi.6260381.xyz/) · [工程导航与验收](docs/engineering/README.md) · [华为站点发布与恢复](deploy/huawei-dev.md)

烤派用 Pi 执行对话、工具调用和定时研究。用户可以在网页或手机上接续会话，管理记忆、模型和工作区，也可以通过绑定的即时通信账号接收回复和研究结果。账号身份归 Mira 统一管理。加入群聊不授予私人数据、模型密钥或工具权限。

**合入 `dev` 会触发现有站点的自动发布。** 面向 `dev` 的 PR 先运行 [Validate](.github/workflows/validate.yml)。合并提交重新验证并打包，检查通过后由华为机上的 systemd 服务接管。该站点没有独立验收实例。`main` 不承担发布，面向 `prod` 的[手动 Docker 流程](.github/workflows/deploy-direct.yml)仅用于独立环境。

## 在本地验证

在仓库根目录使用 Node.js 22.19.0 或更高版本、npm 和 Git。以下步骤不需要真实模型密钥或聊天账号。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node src/entry/main.mjs --channels none --check
npm test
npm --prefix web ci --ignore-scripts --no-audit --no-fund
npm --prefix web run typecheck
npm --prefix web run build
```

`npm test` 会先[准备观澜测试环境](scripts/prepare-guanlan-fixture.mjs)。首次运行需要拉取锁定版本并安装构建依赖。可将 `GUANLAN_DIR` 指向已按该版本构建好的干净检出目录。`--check` 只校验配置，页面与接口联动另见[浏览器回归](docs/engineering/README.md#浏览器回归)。

## 启动与排查

- 复制 [.env.example](.env.example) 到本机未跟踪的 `.env`，只配置所需能力。真实调用可能产生费用。使用独立的状态目录和研究目录，避免本机启动时恢复已有任务或绑定。
- `npm start` 加载本地配置并启动[统一进程](docs/engineering/agt-037-unified-runtime.md)。`npm run start:api-only` 跳过进程级飞书、企微通道，调度和投递仍会运行。QQ 与微信的绑定由 `CLOUD_AGENT_IM_TRANSPORT` 单独管理。
- Web 开发用 `npm --prefix web run dev`。将 `CLOUD_PI_DEV_API` 指向自己的本地网关可代理 `/v1` 和 `/oauth`。登录依赖网关与 Mira ID 配置，[网页会话](docs/engineering/agt-118-web-login-session.md)和[本地管理 API](docs/engineering/agt-034-local-management-api.md)分别说明两侧边界。

## 从哪里读起

| 任务 | 入口 |
| --- | --- |
| 确认产品决定、职责及技术边界 | [产品设计](docs/product-design.md) · [架构](docs/architecture.md) · [组织级 MCP 提案](https://github.com/uichat-mira/.github/blob/main/docs/engineering/mira-cloud-mcp.md) |
| 接入对话或恢复断线 | [Ask 与 SSE](docs/architecture/ask-sse-v1.md) · [多轮会话与记忆](docs/architecture/conversation-and-memory-v1.md) · [移动端兼容演练](docs/engineering/mobile-conversation.md) |
| 管理模型、文件和消息 | [模型注册表](docs/architecture/model-registry-v1.md) · [工作区](docs/architecture/workspace-v1.md) · [IM 绑定](docs/engineering/im-binding.md) |
| 修改代码或排查失败 | [协作约定](AGENTS.md) · [分模块文档、历史验证和当前命令](docs/engineering/README.md) |

## OpenCode 付费 Worker（工程施工）

本仓库使用 [Organization 共享 Mira External Worker](https://github.com/uichat-mira/.github/blob/main/.github/workflows/mira-external-worker.yml)，由 `.github/workflows/mira-external-worker.yml` 作为**受信任的轻量派工入口**。运行时采用 OpenCode Go，默认模型 `deepseek-v4.1-flash`，**每次最多 90 分钟**（包含施工与可信验证）。这只是运行时间上限，不是固定消费额度。

- 仅适用于**已有明确施工授权且仍 OPEN 的工程 Issue**；Issue 关闭、PR、空合同不能派工。必须由拥有当前仓库写权限的**真人维护者**在对应 Issue 留下**完整且未编辑的单行评论 `/worker run`**；也可从 Actions 手动输入 Issue 编号启动。
- Worker 在独立 `feat/worker-*` 分支执行，以 `dev` 为唯一交付目标，使用仓库现有 `npm ci --no-audit --no-fund && npm test` 进行可信验证，交付 **Draft PR**。**不允许**自行合并、关闭 Issue、部署或变更生产权限。
- 密钥通过 GitHub Actions Secret `AI_PROVIDER_OPENCODE_GO_KEY` 提供给共享工作流，**不写入仓库、PR、Issue、日志或用户对话**。新仓库能否使用组织密钥须由实际 Actions 运行或组织密钥访问策略确认；仅有 YAML 引用不构成可用性证据。
- **GitHub 默认分支须为 `dev`**：评论事件和手动 Dispatch 只会从默认分支发现 Caller，实际 Workflow 和 Worker 交付目标均在 `dev`；保留的 `main` 不是生产分支。修改默认分支不会触发产品部署。

该入口只负责工程施工，不是 Cloud Agent 产品自身的运行时。

工程协作遵守 [Mira Organization AGENTS](https://github.com/uichat-mira/.github/blob/main/AGENTS.md) 和 [环境分支规范](https://github.com/uichat-mira/.github/blob/main/docs/engineering/environment-model.md)。华为站点的发布例外见[本仓库手册](deploy/huawei-dev.md)。
