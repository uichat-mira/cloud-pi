# AGT-108 公开应用面与 Mira ID 登记

> 这里说明现行登记协议。真实站点的登记、版本和验收结果见 [#67](https://github.com/uichat-mira/cloud-pi/issues/67) 与关联 PR。

## 1. 公开端点

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/.well-known/mira-application` | 无 | 严格 schema 的应用清单 |
| `POST` | `/mira/verify-registration` | 无 | Mira ID 登记时的 APP_ID/AppSecret 校验 |

这两条路径由 `src/api/owner-gateway.mjs` 的公开白名单转发到 loopback agent API。白名单与 AGT-109 的 `/mcp`、`/.well-known/oauth-protected-resource` 共用同一套 `authorizedPath()` 机制；公开路径不能到达 `/v1/*`。其余路径的鉴权保持不变：`/v1/ask*` 仍需有效 Cloud Auth 会话，owner 管理面仍要求 owner 身份。

公开面限制：

- 请求体上限 `1024` 字节，仅接受 `application/json`；
- 网关按来源 IP 与全局分别限流（默认每 IP 120 次/分钟、全局 600 次/分钟）；
- 登记验证失败按 IP 限制为 10 次/分钟，超过返回 `429`；
- 清单响应与错误体都不包含 AppSecret。

## 2. 实例身份生命周期

首次启动时，`CLOUD_AGENT_STATE_DIR/app-identity.json` 不存在则生成：

```json
{"appId":"cloud-pi-…","appSecret":"…"}
```

- 目录权限收紧为 `0700`，文件权限为 `0600`；
- 首次启动在同目录写完临时文件后用硬链接原子发布，要求状态目录支持同文件系统硬链接。并发启动共用首个成功发布的身份。已有文件损坏或文件系统不支持时停止启动，保留原身份待查。
- 后续启动复用同一文件，**APP_ID 与 AppSecret 不因升级或重启改变**；
- 文件只存在于状态目录，不写入源码、镜像、日志、公开清单或 Git；
- 若发现文件权限过宽，启动时记录告警并自动收紧为 `0600`。选择自动收紧而不是拒绝启动，是因为收紧是可逆且不改变身份的安全修复；如果权限最终仍无法收紧，启动失败，避免以其他用户可读的状态提供密钥。

查看身份（不要打印 AppSecret）：

```bash
STATE_DIR=${CLOUD_AGENT_STATE_DIR:-.work/cloud-agent}
stat -c '%a %n' "$STATE_DIR" "$STATE_DIR/app-identity.json"
node -e 'const f=require("fs").readFileSync(process.argv[1],"utf8"); console.log(JSON.parse(f).appId)' \
  "$STATE_DIR/app-identity.json"
```

## 3. 清单内容

清单由 `src/mira/application.mjs` 从实例身份和 AGT-109 的 `buildMcpServiceDeclaration()` 构造，不维护手写副本。固定公开值：

- `projectId: "cloud-pi"`、`name: "烤派"`、`description: "由 Mira 支持的云端智能体"`、`manifestRevision: 3`（保留第 2 版的服务标识与权限，更新品牌文案，新增同源 `iconUrl`，指向 `/brand/icon.png`）；
- `homeUrl: "https://pi.6260381.xyz/"`；
- `oauth.clientId: "cloud-pi-6260381"`、`oauth.redirectUris: ["https://pi.6260381.xyz/oauth/callback"]`；
- `registrationVerification.endpoint: "https://pi.6260381.xyz/mira/verify-registration"`；
- `services[0]` 为 `serviceId: "ask"` 的 MCP 服务，协议版本 `2026-07-28`，端点 `https://pi.6260381.xyz/mcp`；
- `services[1]` 为 `serviceId: "conversation"` 的 HTTP 服务，资源 `https://pi.6260381.xyz/v1`，端点 `https://pi.6260381.xyz/v1/conversations`，scope `conversation`，`targets: ["mobile"]`（AGT-117）。

`/mcp` 已由 AGT-109 实现；本卡不修改其协议、错误码或鉴权语义。所有清单 URL 与登记 Origin 同源，`redirectUris` 不含 query/fragment/通配。

## 4. 在 Mira ID 登记

1. 确认实例已启动，并可从公网访问 `https://pi.6260381.xyz/.well-known/mira-application`；
2. 按上一节命令从状态目录取得 `appId` 与 `appSecret`，不要将 `appSecret` 写入聊天、Issue、PR 或日志；
3. 打开 Mira ID「我的应用 → 登记应用」，填写：
   - Origin：`https://pi.6260381.xyz`
   - APP_ID：状态文件中的 `appId`
   - AppSecret：状态文件中的 `appSecret`
4. Mira ID 会读取清单并 `POST {appId, appSecret}` 到验证端点；仅当本地比较成功且返回 `{"ok":true,"appId":"…"}` 时登记通过。

可手工验证（`APP_ID`/`APP_SECRET` 从 shell 环境读取，避免进入命令历史）：

```bash
curl -sS https://pi.6260381.xyz/.well-known/mira-application
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H 'content-type: application/json' \
  --data "{\"appId\":\"$APP_ID\",\"appSecret\":\"$APP_SECRET\"}" \
  https://pi.6260381.xyz/mira/verify-registration
```

## 5. 边界与未完成

- 本仓库不保存 Mira ID 登记后的状态；登记关系与 owner 归属由 Mira ID 维护。
- 本卡不实现 OAuth 授权码/PKCE 登录；`oauth` 字段只是登记合同要求，下一张卡再实现回调行为。
- 公开面失败限流是进程内状态；多实例部署需要额外的边缘限流。
