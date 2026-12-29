# IM 绑定（飞书 / QQ / 微信 iLink）

[统一入口](../../src/app.mjs)装配绑定服务。离线测试覆盖状态机、持久化、错误码和页面交互。真实扫码、私聊往返及线上部署需要各自的运行证据。

本文覆盖 AGT-136 之后的绑定交互。历史背景见
[AGT-133 octop-gateway](agt-133-octop-gateway.md)。AGT-138 起 QQ / 微信默认走
[Node 原生 transport](agt-138-native-im.md)，sidecar 仅作显式回退。

## 绑定方式一览

| 平台 | 主路径 | 兜底 | 前置条件 |
| --- | --- | --- | --- |
| 飞书 | 飞书 App 扫码创建/授权应用（官方 SDK `registerApp`） | 一次性 `/bind <token>` 绑定码 | 无预置应用凭证；扫码结果即为 `cli_*` 应用凭证 |
| QQ | 官方 connector 扫码 + 官方 QQBot 私聊 | `octop` transport 的 sidecar | 默认 `CLOUD_AGENT_IM_TRANSPORT=native`；回退时需部署 sidecar |
| 微信 (iLink) | 官方 iLink 扫码 + `getupdates` 私聊 | `octop` transport 的 sidecar | 默认 `CLOUD_AGENT_IM_TRANSPORT=native`；回退时需部署 sidecar |

QQ / 微信的二维码由官方扫码接口生成，凭证是扫码产物，不需要预先申请机器人资质。
`native` 模式不启动任何 Python 进程；`octop` 模式保留 AGT-133 的 sidecar 路径。
飞书同样通过官方 SDK 扫码创建应用，不需要用户先去开放平台手工建应用。

## Web 接口

所有接口都要求已登录的 Mira 会话；写操作还需要精确的 `Origin`（和 CSRF cookie 存在时
的 double-submit token）。绑定按 Cloud Auth 账号隔离。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| `GET` | `/v1/im/bindings` | 三平台绑定状态、transport / 飞书能力 |
| `POST` | `/v1/im/bindings/feishu/qr` | 启动飞书扫码注册，返回 `registrationId` 与二维码 URL |
| `GET` | `/v1/im/bindings/feishu/qr/{registrationId}` | 轮询飞书注册状态与剩余有效期 |
| `POST` | `/v1/im/bindings/qr` | 启动 QQ / 微信扫码任务 |
| `POST` | `/v1/im/bindings/qr/poll` | 轮询 QQ / 微信扫码任务 |
| `POST` | `/v1/im/bindings/token` | 生成飞书一次性绑定码（兜底，非默认路径） |
| `DELETE` | `/v1/im/bindings/{platform}` | 解绑，立即停止入站路由 |

### 飞书扫码状态

`pending → qr_ready → polling → success`，任一步可进入 `expired` / `failed`。

- `qr_ready` / 轮询响应携带 `qrcodeUrl`（前端渲染为二维码，不经过第三方图片服务）。
- SDK 返回 `slow_down` 时，状态视图带有 `pollIntervalMs`，Web 端按该间隔退避轮询。
- 同一账号同时只允许一个进行中的注册（`registration_in_progress`）。
- 默认 `createOnly`，避免误绑或覆盖已有应用的 webhook 配置；当账号已有绑定或显式传入
  `appId` 时，重新扫码走“更新该应用配置”。
- 成功后服务端把 `client_id` / `client_secret` 写入
  `im/credentials/<account>/feishu.json`（`0600`），绑定记录写入
  `im/bindings/<account>/feishu.json`，并启动飞书 WebSocket 长连接（无需公网回调）。
  若当前进程启动通道失败，绑定与凭证仍保留并记录失败日志；重新扫码或重启/预配置可恢复。
- 扫码结果缺少扫描用户 `open_id` 时视为失败，避免持久化无法路由的凭证。

### 飞书重启恢复

每个进程只运行一个飞书应用。扫码成功后，新应用接替当前通道。
`im/feishu-active.json` 仅保存账号、绑定和应用标识，密钥仍只保存在凭证文件内。

- `auto` 启动时优先使用已配置的飞书应用，没有预配置时才恢复扫码应用。
  `none` 跳过预配置通道，仍恢复账号扫码绑定。显式指定 `wecom` 时不启动飞书。
- 启动时核对活动绑定、反向索引和受限权限的凭证。旧数据没有选择记录时，只自动恢复唯一可用的扫码应用。
  存在多个候选时，请用需要接收消息的账号重新扫码。仅有一次性绑定码的账号仍需已有应用。
- 解绑当前扫码应用后断开连接，再次启动也不会切回旧应用。恢复失败会记录脱敏告警并保留绑定，
  可在重新扫码或下次启动时重试。管理 API 和其他通道不依赖飞书连接成功。

### QQ / 微信扫码状态

`pending → scanned → success`，任一步可进入 `expired` / `failed`。二维码与轮询由
所选 transport 完成；成功后的机器人凭证写入 `im/credentials/<account>/<platform>.json`
（`0600`）。Web 端用 `qrcode.react` 在本地渲染 `qrcodeUrl`，不依赖外部跳转；过期后可
重新生成二维码。

- `native`：QQ 通过 `startQrConnect` 回调映射状态；微信调用 iLink
  `get_bot_qrcode` / `get_qrcode_status`，只允许 `ilinkai.weixin.qq.com`。
- `octop`：沿用 AGT-133 的 sidecar 会话状态机。
- 扫码成功后，原生运行时为每个账号/平台维护一个私聊连接：QQ 走官方 QQBot
  WebSocket，微信走 iLink `getupdates` / `sendmessage`；私聊文本复用
  `binding-turn.mjs` 的账号解析、会话与模型调用链路。
- QQ 群内明确 @ 机器人时会回复一条无状态、无工具、不读取绑定账号会话或记忆的
  通用回答；未 @ 的群消息不再触发回复，但会在群内"获取全部消息"开启时进入进程内
  有界最近记录（每群最多 30 条 / 4000 字），用于下一次 @ 时的上下文，重启后清空且
  不读取平台历史。机器人自身消息与其他消息类型忽略。微信仍只处理私聊文本。

## 错误码

错误响应形如：

```json
{
  "ok": false,
  "error": {
    "code": "busy",
    "message": "...",
    "imCode": "sidecar_not_configured",
    "hint": "可操作提示",
    "summary": "已脱敏的平台摘要（可选）"
  }
}
```

前端按 `imCode` 展示不同文案，**不得**再统一显示「服务暂时不可用，请稍后重试」。

| `imCode` | 含义 | 页面行为 |
| --- | --- | --- |
| `sidecar_not_configured` | `octop` 模式未配置 `CLOUD_AGENT_OCTOP_URL` / `CLOUD_AGENT_OCTOP_SECRET`，或未部署 sidecar | 显示「扫码服务未配置」与所需配置项，禁止出码 |
| `sidecar_unreachable` | `octop` 已配置但连接失败 / 超时 / 启动失败 | 显示「扫码服务无法连接」，可重试 |
| `sidecar_rejected` | `octop` sidecar 拒绝请求（共享密钥不一致等） | 显示「扫码服务拒绝了请求」，提示检查密钥 |
| `not_configured` | `native` 依赖/配置缺失，或微信 base URL 不在允许 host | 显示「服务端未启用扫码绑定」，提示检查服务端配置 |
| `unreachable` | `native` 访问 IM 平台网络失败 / 超时 | 显示「扫码服务无法连接」，可重试 |
| `upstream_rejected` | `native` 平台拒绝请求或返回非法/跨 host 数据 | 显示「IM 平台拒绝了扫码请求」，可重新生成 |
| `invalid_credentials` | 平台扫码结果缺少可用凭证 | 提示重新扫码 |
| `qr_failed` / `sidecar_error` / `invalid_response` | sidecar 未能完成扫码 | 提示重新生成二维码 |
| `registration_in_progress` | 同一账号已有飞书扫码注册 | 提示完成或等待过期 |
| `feishu_registration_unavailable` | 服务端未启用飞书扫码注册能力 | 显示「飞书扫码注册不可用」 |
| `identity_already_bound` | 该 IM 身份已绑定其他 Mira 账号 | 提示先在原账号解绑 |

错误响应不包含密钥、内部地址或堆栈；平台错误摘要会移除 URL、loopback 地址和长
token 形态的字符串。

## 配置项（仅名称）

Node / Agent：

```sh
CLOUD_AGENT_IM_TRANSPORT=native                      # 默认；octop 回退旧 sidecar
CLOUD_AGENT_WEIXIN_BASE_URL=https://ilinkai.weixin.qq.com/  # 可选，host 必须匹配
CLOUD_AGENT_IM_QR_TTL_MS=600000                      # 可选
CLOUD_AGENT_IM_FEISHU_REG_TTL_MS=600000              # 可选，飞书注册任务上限

# 仅 CLOUD_AGENT_IM_TRANSPORT=octop 时需要：
CLOUD_AGENT_OCTOP_URL=http://127.0.0.1:8795
CLOUD_AGENT_OCTOP_SECRET=<>=16 字符，与 sidecar 共享>
CLOUD_AGENT_OCTOP_UNIT=cloud-pi-octop-gateway        # 可选
CLOUD_AGENT_OCTOP_WAKE_FILE=/var/lib/cloud-pi/state/im/octop-sidecar.wake
```

飞书可选预配置（扫码会覆盖/创建并持久化）：`FEISHU_APP_ID`、`FEISHU_APP_SECRET`。
已配置时卡片显示脱敏后的应用 ID，并允许重新扫码更新。

仅在回退到旧版桥接时按 [AGT-133 配置](agt-133-octop-gateway.md#configuration)设置。

## 持久化布局

```text
<STATE_DIR>/im/
  bindings/<accountId>/<platform>.json      active binding record
  index/<platform>/<sha256(externalId)>.json inbound reverse lookup
  tokens/<sha256(token)>.json              one-time Feishu token (0600 binding path)
  tokens/active/<accountId>/<platform>.json
  feishu-active.json                       selected QR app or null after unbind (0600)
  credentials/<accountId>/<platform>.json  bot credentials (0600)
  qr/<accountId>/<platform>.json           QQ/WeChat QR session metadata (no secrets)
```

## 验证状态

- 离线测试：`tests/agt-136-im-binding-qr.test.mjs` 覆盖飞书注册状态机、单账号单任务、
  过期、身份冲突、`0600` 凭证持久化、一次性绑定码兜底、`octop` 三种错误码与错误脱敏。
- 离线测试：`tests/agt-138-native-im.test.mjs` 覆盖 transport 选择、QQ connector 回调
  映射、iLink 扫码状态与 host 白名单、`not_configured` / `unreachable` /
  `upstream_rejected`，以及原生私聊文本完成一轮账号会话与回复。
- [私聊发送方回归](../../tests/agt-140-native-sender-authz.test.mjs)覆盖 QQ 与微信的身份缺失、不匹配和合法回复。原生私聊只接受绑定的发送方，身份无法确定时直接丢弃。
- [飞书重启回归](../../tests/agt-129-feishu-restart.test.mjs)和 [QQ、微信重启回归](../../tests/agt-129-native-restart.test.mjs)
  使用临时状态目录和模拟平台，检查重启后接续原会话、账号隔离和解绑后不重连。
- 真实验收使用测试账号扫码并私聊，记录会话。服务重启后不重新扫码，确认第二条私聊在原会话中收到回复，
  解绑后检查再次启动不会恢复该连接。
- 本节的离线用例没有执行真实飞书、QQ、微信扫码与私聊往返。
