# AGT-121 iOS Web Clip：主屏入口描述文件与页脚下载

> 状态：描述文件、页脚入口、自动化校验与文档已实现。根测试、`web/` 类型检查与
> 生产构建本地通过。**iOS 真机安装/打开/卸载未验证**；站点公网托管与
> `application/x-apple-aspen-config` 响应头由 AGT-122 承担。本卡不声称线上可用。

## 1. 交付面

| 面 | 文件 | 作用 |
| --- | --- | --- |
| 描述文件 | `web/public/cloud-pi-webclip.mobileconfig` | 静态 plist，Vite 构建时原样复制到 `web/dist/` 根目录 |
| 共享契约 | `web/src/lib/webclip.ts` | 固定 URL/标识符/文件名常量与 iOS 平台判定 |
| 页脚入口 | `web/src/App.tsx`（`SiteFooter`） | iOS 显示下载，其他平台显示“仅 iOS”提示与安装说明 |
| 样式 | `web/src/styles.css`（`.app-footer*`） | 页脚布局与安装说明折叠块 |
| 校验 | `tests/agt-121-ios-webclip.test.mjs` + `tests/helpers/plist.mjs` | 无第三方依赖解析 plist 并断言契约 |
| 命令 | `npm run test:webclip` | 单独运行本卡校验 |

`web/public/` 中的文件不使用任何请求参数、Cookie、登录态或运行时拼接；下载的是同一份
静态资产。

## 2. 描述文件契约（固定值）

| 键 | 值 |
| --- | --- |
| `PayloadType`（根） | `Configuration` |
| `PayloadIdentifier`（根） | `xyz.6260381.pi.webclip` |
| `PayloadDisplayName`（根） | `云 Pi 主屏入口` |
| `PayloadOrganization`（根） | `Mira` |
| `IsRemovable`（根） | `true` |
| `PayloadContent[0].PayloadType` | `com.apple.webClip.managed` |
| `PayloadContent[0].Label` | `云 Pi` |
| `PayloadContent[0].URL` | `https://pi.6260381.xyz/` |
| `PayloadContent[0].IsRemovable` | `true` |
| `PayloadContent[0].FullScreen` | `true` |
| `PayloadContent[0].Icon` | 内嵌 180×180 PNG（`<data>` base64） |

`PayloadUUID` 使用固定 UUID，保证同一提交产物稳定、可审计。文件只含一个 Web Clip
payload，**不含** `com.apple.security.root`、VPN、Wi-Fi、代理、账号或任何凭据。`URL`
精确等于 `CLOUD_AGENT_PUBLIC_ORIGIN` 默认值，无查询参数、片段或 userinfo。

## 3. 页脚入口行为

- iOS/iPadOS（含 iPadOS 13+ 桌面版 UA 中的 `Macintosh ... Mobile`）显示
  “下载 iOS 描述文件（.mobileconfig）”，`href=/cloud-pi-webclip.mobileconfig`，
  文件名以 `.mobileconfig` 结尾。
- 其他平台（桌面 Safari/Chrome、Windows、Android、空 UA）不提供下载链接，只显示
  “仅 iOS 可安装 Web Clip”。
- 登录页同样渲染页脚，因为描述文件本身不产生登录态，未登录用户也需要能先安装入口。
- 安装说明折叠块明确写明“不包含登录凭证、账号或密码；安装后打开仍需 Mira ID 登录”。

### 3.1 安装步骤

1. 用 Safari 打开 `https://pi.6260381.xyz/` 并点击页脚下载描述文件。
2. 打开「设置」→「已下载的描述文件」→「安装」。
3. 回到主屏，点击「云 Pi」图标打开站点。

未签名描述文件在 iOS 上会显示“未验证”，这是预期提示；本卡不做签名或 MDM 静默下发。

### 3.2 移除方式

「设置」→「通用」→「VPN 与设备管理」→ 选择「云 Pi 主屏入口」→「移除描述文件」，
主屏图标随之消失。

### 3.3 iOS 限制

受 iOS 版本差异影响，主屏 Web Clip 与 Safari 的存储可能不共享，首次从主屏打开可能
需要重新登录。这是产品预期内的限制，描述文件不携带登录态，也不能用来绕过登录。

## 4. 交给 AGT-122 的 MIME 约定

AGT-122 静态托管必须在响应 `cloud-pi-webclip.mobileconfig` 时返回：

```text
Content-Type: application/x-apple-aspen-config
```

否则 iOS 可能把它当作普通文本而不是配置描述文件。Caddy 示意（由 AGT-122 落地，本卡
不修改 `deploy/`）：

```caddyfile
@mobileconfig path /cloud-pi-webclip.mobileconfig
header @mobileconfig Content-Type "application/x-apple-aspen-config"
```

文件名保持 `.mobileconfig` 后缀。内容为静态资产，不得由请求参数或模板动态生成。

## 5. 安全与凭据审计

文件为静态 plist；平台 UA 只用于页脚显示分支，不参与文件内容生成。审计命令与输出：

```bash
F=web/public/cloud-pi-webclip.mobileconfig
python3 -c "import plistlib; p=plistlib.load(open('$F','rb')); print(p['PayloadType'], p['PayloadContent'][0]['URL'])"
# Configuration https://pi.6260381.xyz/

grep -aEi 'token|password|passwd|secret|credential|cookie|authorization|mcs_v1|mas_v1|com\.apple\.security\.root' "$F"
# （无输出）

grep -ao 'https://[^<]*' "$F"
# https://pi.6260381.xyz/

sha256sum "$F"
# 95747f5e4b6d5325eb68af159c97dd66549e807ba83cbea92730fce02181b229  web/public/cloud-pi-webclip.mobileconfig
```

## 6. 已执行验证

```bash
node --test tests/agt-121-ios-webclip.test.mjs
# tests 7 / pass 7 / fail 0

npm run test:webclip
# 同上

npm test                       # Node 22.23.5（CI 使用 Node 22.19.0）
# tests 858 / pass 858 / fail 0 / cancelled 0

cd web && npm run typecheck    # exit 0
cd web && npm run build        # exit 0；dist/cloud-pi-webclip.mobileconfig 已生成
```

`tests/helpers/plist.mjs` 为自包含 plist 解析器；测试断言根 `PayloadType`、
`PayloadIdentifier`、`PayloadDisplayName`/`PayloadOrganization`、`IsRemovable`、唯一
`com.apple.webClip.managed` payload、`Label`、精确 `URL`、内嵌 PNG 图标，并断言不存在
根证书 payload 与疑似凭据键/值以及 URL 查询/片段/userinfo。

## 7. 验收证据矩阵（真机部分未验证）

| 验收项 | 状态 | 证据 / 缺口 |
| --- | --- | --- |
| AC1 页脚仅合适平台可下载，MIME/文件名正确 | 部分完成 | 页脚平台分支与文件名由单测覆盖；下载响应 `Content-Type` 由 AGT-122 配置，**未在公网验证** |
| AC2 文件通过 plist 校验 | 已验证 | `python3 plistlib` 解析成功；`tests/agt-121` 结构断言通过 |
| AC3 iOS 真机安装后出现图标、点击打开首页、删除后消失 | **未验证** | 当前 `pi.6260381.xyz` 仍为旧镜像且无可用 iOS 设备；需后续真机执行并注明 iOS 版本 |
| AC4 内容审计不含凭据/账号/URL 参数/token | 已验证 | 第 5 节审计命令与输出，未命中 |
| AC5 未登录安装后打开仍需登录，附截图 | **未验证** | 依赖 AC3 真机安装与真实登录页；见第 3.3 节限制说明，本卡不声称已证明 |

真机步骤（后续执行）：在 iOS 设备上用 Safari 下载并安装描述文件 → 截图主屏图标 →
未登录点击图标截图登录页 → 删除描述文件 → 截图图标消失；记录 iOS 版本。

## 8. 依赖与未做

- 依赖 AGT-122 把 `web/dist` 与 `/v1`、`/oauth` 同源托管，并返回正确
  `application/x-apple-aspen-config`。
- 不做 MDM/EMM、描述文件签名、Android 对等物或任何预置凭据；不修改 `deploy/`、Caddy、
  `Dockerfile` 或镜像。
