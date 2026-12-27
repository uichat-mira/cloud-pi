# 烤派 · 华为机 dev 发布

维护者于 2026-12-27 指定 `dev` 为现有华为站点的发布源。这个站点一直由合入 dev 的版本直接提供服务。当前没有独立的验收实例，发布不经过 test 和 prod，保留两条历史分支。此例外只适用于烤派华为机。

## 发布与核对

1. 提交到 dev 的 PR 运行离线测试、发布脚本的故障恢复测试、Web 类型检查和构建，以及 Linux 运行时配置检查。PR 不读取服务器凭据。
2. 合入 dev 后，Validate 对合并提交重跑检查。在 Ubuntu x64 上打包受 Git 跟踪的文件、Web 产物和 Linux 生产依赖。Mira Gate 同时要求测试与构建成功。GitHub Actions 保存该包一天。
3. 发布作业仅在本仓库的 dev 运行。使用 production 环境和组织凭据 `HW_DEPLOY_HOST`、`HW_DEPLOY_USER`、`HW_DEPLOY_PASSWORD`，端口为 22。SSH 主机校验使用 `deploy/huawei.known_hosts` 中的公开主机密钥。主机更换后先独立核对公钥。密钥授权应限于需要它的仓库。
4. 校验包摘要和 dev 提交后，将文件同步到独立的候选目录。相同文件由服务器就地复制，不共享写入。切换前再核对 dev。宿主机以文件锁串行执行，systemd 短期单元负责完成切换和恢复。只重启 `cloud-pi-agent`、`cloud-pi-gateway`。保留旧应用和停机时的数据快照，成功后保留最近两份本流程的备份。
5. 核对两个进程的实际工作目录、Agent 健康、未登录网关响应、经过本机 Nginx 的页面和 Mira ID 清单。通过后写入 `/opt/cloud-pi/.deployed-cloud-pi-sha` 和宝塔部署记录。最后由 GitHub 执行机复核公网页面与清单。真实用户登录、模型响应和 IM 收发另行验收。

在宝塔的「网站 → 反向代理」中查找 `pi.6260381.xyz`。打开站点目录查看 `DEPLOYMENT.txt`，包含提交、Actions 链接和北京时间。域名经宝塔 Nginx 转发到回环网关 8793，应用由 systemd 管理。现有 HTTP 和 HTTPS 分别使用独立的虚拟主机配置。不要在面板中重复建站或覆盖 TLS 和 SSE 配置。

## 维护

- 固定应用目录为 `/opt/cloud-pi/app`。状态目录为 `/opt/cloud-pi/data`，研究记录在其子目录中。业务凭据由服务读取 `/opt/cloud-pi/secrets/agent.env`。禁止把这些目录打进制品。发布不改 Nginx、证书、旧 Octop 服务或穿云。
- 预检或传输失败时旧程序保持在线。停机后若启动或本机检查失败，脚本恢复应用和版本记录，并再次检查旧程序。恢复应用时保留当前业务数据，数据快照不自动覆盖在线记录。
- 若传输中断或最后的外部检查失败，请核对部署记录、`journalctl -u cloud-pi-release-<run_id>-<attempt>` 和健康状态。外部网络故障不触发盲目回退。确认后可在 dev 手动运行 Validate 重发当前提交。回退代码用 revert PR，使 dev 与部署版本一致。不要使用旧的 Docker 发布流程覆盖这台主机。
