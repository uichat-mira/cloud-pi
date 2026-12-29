# 烤派工程导航

先看[项目入口](../../README.md)和[发布手册](../../deploy/huawei-dev.md)。下表按排查路径组织，早期卡片记录各自交付时的范围。运行入口和协议有变化时，优先对照当前实现、测试与所属任务，历史记录只证明当时验证过的场景。

## 按问题找入口

| 遇到的问题 | 先看 | 对照 |
| --- | --- | --- |
| 进程启动失败、重启后任务没发出 | [统一运行入口](agt-037-unified-runtime.md) · [调度与投递](agt-033-scheduler-delivery.md) | [装配顺序](../../src/app.mjs) · [投递实现](../../src/delivery/) |
| 登录跳转、网关或管理接口异常 | [应用登记](agt-108-mira-application.md) · [OAuth](agt-116-oauth-login.md) · [网页登录会话](agt-118-web-login-session.md) | [本地管理 API](agt-034-local-management-api.md) · [网关](../../src/api/owner-gateway.mjs) |
| 网页或手机续传失败 | [Web 客户端](agt-119-web-client.md) · [iOS Web Clip](agt-121-ios-webclip.md) · [移动接入](mobile-conversation.md) | [Ask 事件](../architecture/ask-sse-v1.md) · [共用请求样例](../../tests/fixtures/mobile-conversation/wire.json) |
| 会话重复、漏答、记忆串入 | [多轮会话与记忆](../architecture/conversation-and-memory-v1.md) | [会话](../../src/conversation/) · [记忆](../../src/memory/) · [Ask](../../src/ask/) |
| 模型额度、输出截断、工具次数 | [模型注册表](../architecture/model-registry-v1.md) · [Ask 工具预算](agt-166-ask-tool-budget.md) | [Pi 运行时](../../src/runtime.mjs) · [研究执行](agt-028-live-research.md) |
| 附件解析、工作区读写 | [工作区](../architecture/workspace-v1.md) · [Office 文件](agt-151-office-documents.md) · [OCR 和旧格式](agt-153-office-ocr-legacy.md) | [文档处理](../../src/office/) |
| 飞书扫码、私聊、群消息 | [绑定](im-binding.md) · [飞书路由](agt-029-feishu-channel.md) | [研究指令](agt-032-feishu-research.md) · [目标与协作](agt-035-feishu-collaboration.md) |
| 企业微信消息与主动投递 | [企业微信通道](agt-036-wecom-channel.md) · [接入笔记](agt-036-wecom-integration-notes.md) | [设计边界](../architecture/wecom-channel.md) · [适配器](../../src/channels/wecom/) |
| QQ 或微信绑定后无回复 | [默认原生通道](agt-138-native-im.md) · [绑定状态](im-binding.md) | 仅显式选择 `octop` 时看[旧版桥接](agt-133-octop-gateway.md) |
| 观澜与 MCP | [观澜接入](agt-038-real-guanlan-mcp.md) · [对外 MCP 服务](agt-109-mcp-server.md) | [原型边界](p0-mcp-poc.md) · [运行时配置](agt-027-live-runtime.md) |

移动端继续使用清单修订 3 的 `http/1`。兼容演练中的其他声明用于隔离测试，不可直接替换已登记服务。

## 离线验收

先按[本地验证步骤](../../README.md#在本地验证)安装依赖和准备观澜。以下命令在仓库根目录运行，按需选用。

```sh
node scripts/agt-03x/self-test.mjs
node scripts/agt-03x/self-test.mjs --full --out .work/acceptance/offline.txt
node scripts/agt-03x/d-failure-modes.mjs --evidence .work/acceptance/d.jsonl
```

- 自测默认和 `--no-write` 都只打印结果。`--out` 显式保存汇总，单场景的 `--evidence` 指定 JSONL 文件。不要把新结果覆盖到历史证据里。
- 父脚本会隔离用户目录和业务凭据，检查子场景的退出码与关键结果。`--full` 还检查 C3 全量测试。自测退出 0 表示各场景均给出了预期判定。
- 单独运行 D 时，D1 和 D3 包含企微路由与去重，D6 覆盖停止指令。D2 的错密钥实测未自动执行，整组会以 `blocker` 退出 3。若其他项有失败，需单独排查。真实平台登录、收发和站点发布各自另需实测。

## 浏览器回归

构建 `web/dist` 后，在已有 Python Playwright 和 Chromium 的环境运行 `python3 scripts/web/browser-smoke.py`。也可用 `--browser` 指向本地 Chrome 可执行文件。脚本在 1280 和 390 像素宽度下使用合成接口，验证模型编辑、发现与保存、关闭后清空密钥、会话失效和三种扫码卡片。真实扫码与模型供应商调用不在此测试内。

## 2026-12-29 本地复核

在 macOS 和 Node.js 22.23.2 上复测代码版本 `3a7c543`，对照 `ee27a50`。全仓 1,095 项通过，无跳过。下表列的是可复跑的专项结果，工单状态和线上验收另行核对。

| 事项 | 已核对 | 证据范围 |
| --- | --- | --- |
| [#63](https://github.com/uichat-mira/cloud-pi/issues/63) 存储清理 | [Ask 存储测试](../../tests/agt-102-ask-store.test.mjs)连续运行 10 次，每次 14 项通过，退出码和失败计数均为 0。另测连续两次空闲 `flush()` 成功 | 本机无清理错误，未重跑原 Ubuntu 环境 |
| [#137](https://github.com/uichat-mira/cloud-pi/issues/137) 私聊身份 | [5 项](../../tests/agt-140-native-sender-authz.test.mjs)通过。对缺失、错配的发送者及无效绑定拒绝处理，合法发送者可获得回复 | 覆盖 QQ 私聊和微信的模拟入站，未实扫 |
| [#138](https://github.com/uichat-mira/cloud-pi/issues/138) 观澜权限 | [8 项](../../tests/agt-141-owner-only-guanlan.test.mjs)通过。只有受信的维护者研究可装配观澜工具，未配置维护者时不装配 | 覆盖账号来源、调度和入口配置，未请求线上委派 |
| [#164](https://github.com/uichat-mira/cloud-pi/issues/164) 手机对话 | [4 项](../../tests/agt-210-mobile-conversation.test.mjs)通过。会话与 Ask 短票互不通用，切换、续传和取消可独立执行 | 本地 HTTP 与合成账号，保留现有声明，未切换生产授权 |

[投递恢复测试](../../tests/delivery-restart.test.mjs)覆盖三段报告的末段、并发重试和应用重启。另用旧版读取新版写入的分段消息并追加，再用新版读取，内容一致。两个版本交叉读取已完成的 Ask 快照也保留了回答、用量与 `length`。这些检查只覆盖样例读写，不涉及线上数据迁移或整机回退。

## 历史材料

- 原型与当时的实验记录见[运行时调用](agt-027-live-evidence.md)、[研究验收](agt-028-verification.md)、[飞书往返](agt-029-live-evidence.md)和[调度原型](agt-030-scheduler-poc.md)。
- 2026 年 11 月的[企微验收矩阵](acceptance-matrix.md)和[小服务器方案](deployment-small-vps.md)用于追溯原始设计。当前站点的发布、核验与恢复操作统一看[华为机手册](../../deploy/huawei-dev.md)。
