# AGT-119 Web 对话面：会话列表与多轮流式聊天

> 状态：`web/` 独立 Vite + React + TS 客户端已实现，纯协议层单测、类型检查与生产构建
> 本地通过。真实服务端 + 真实模型的两轮 T3、浏览器取消/断线/410/删除手工走查、首字
> p50 实测与公网静态托管（AGT-122）不在本卡证据内，不得据此声称线上可用。

## 1. 交付面

- `web/`：独立子包，构建依赖只在该子包的 `package.json`；根 `package.json` 未新增依赖。
- `web/src/api/client.ts`：同源 `fetch` 封装，自动携带 `cloud_pi_session` Cookie 与
  `cloud_pi_csrf` → `x-csrf-token` 双提交头；统一解析 `{ ok, data | error }` 信封。
- `web/src/lib/sse.ts`：增量 SSE 分帧（跨 chunk/CRLF/心跳）、`cloud.pi.ask.v1` 解码、
  严格 `seq` 去重、`delta` 拼接与终态状态机。
- `web/src/lib/errors.ts`：SSE `error.code` 与 HTTP `409/429/402/401/403/404` 到可操作
  文案的映射。
- `web/src/lib/conversations.ts`：`updatedAt` 降序（同 id 稳定 tie-break）、分页合并去重、
  删除、旧消息页前插去重。
- `web/src/lib/backoff.ts`：指数退避（500ms → 10s 上限），供断线续传使用。
- `web/src/App.tsx`：会话列表/翻页、详情、终态历史、发送、逐帧渲染、取消、重连、410
  终态回退、重命名、删除、空/加载/未登录/离线态。

未修改 `Dockerfile`、`deploy/`、Caddy 或镜像；静态托管与网关接入仍由 AGT-122 承担。

## 2. 行为要点

1. 历史只来自 `GET /v1/conversations/:id/messages`；发送只提交当前 `content` 与幂等
   `clientRequestId`，客户端不提交历史。
2. 流式读取使用 `GET /v1/ask/:runId/events`，续传带 `Last-Event-ID: <lastSeq>`；客户端
   只接受 `seq > lastSeq` 的 `delta`，因此重放边界重复不会导致文本重复。
3. 逐帧 `setState` 以约 40ms 合并写出，避免每个 token 触发一次 React 渲染；`done` 后
   立即 `GET messages`，以服务端终态为准。
4. 网络中断按指数退避重连；HTTP `410` / `EVENTS_EXPIRED` 回退到 `GET /v1/ask/:runId`
   取终态回答并刷新历史。
5. 取消按钮真实调用 `POST /v1/ask/:runId/cancel`；界面等待 `CANCELLED`，超时后回退
   `GET /v1/ask/:runId`，不会残留 loading。
6. `409`（同会话在飞）、`429`（并发/速率）、`402`（预算）分别映射为不同可操作提示；
   `401` 进入重新登录引导；错误不会被 `console.log` 吞掉。

## 3. 本地运行

```bash
cd web
npm install
npm run dev       # http://localhost:5173
npm run typecheck
npm run build     # 产物在 web/dist（已 gitignore）
```

生产/预发布由 AGT-122 把 `web/dist` 与 `/v1`、`/oauth` 同源托管。Vite 的
`CLOUD_PI_DEV_API` 可选代理仅用于连接一个已运行的网关；完整 Mira ID 登录回调仍要求
同源 HTTPS 部署，不能把本地 Vite 端口当作线上同源环境。

## 4. 验证记录（本卡已执行）

```bash
node --test tests/agt-119-web-client.test.mjs   # 12 pass / 0 fail
cd web && npm run typecheck                      # pass
cd web && npm run build                          # pass；vite build 生成 dist
npm test                                         # 根测试 843 pass / 0 fail
```

根 `npm test` 需要先安装根依赖（`npm ci`）；本卡未向根 `package.json` 增加依赖。

单测覆盖：SSE 分帧与跨 chunk、心跳、未知事件/字段忽略、`seq` 去重、`CANCELLED` 状态、
错误码与 HTTP 状态映射、会话排序/分页合并、仅终态历史、旧消息去重、退避上限。

## 5. 未完成的验收证据

| 验收项 | 状态 | 缺口 |
| --- | --- | --- |
| 两轮多轮引用 | 未实测 | 需真实服务端 + 真实模型 T3，附脱敏事件序列 |
| 逐帧去重/非整段 | 单测通过，未实测链路 | 需浏览器观察真实 SSE |
| 取消无残留 loading | 代码实现，未手工走查 | 需真实运行中取消 |
| 断线 10s / 410 回退 | 代码实现，未手工走查 | 需真实断网与过期事件日志 |
| 删除同步消失 | 代码实现，未手工走查 | 需浏览器删除后核对列表/历史 |
| 首字 p50 ≤3s | 未测量 | 需服务端侧计时口径与真实模型数据 |

移动端/真机未验证，也不在本卡声称范围内。
