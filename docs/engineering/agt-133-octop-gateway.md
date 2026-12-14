# AGT-133 — QQ / WeChat (iLink) QR binding via octop-gateway

Status: implementation landed on `dev` candidate branch; **live QQ/WeChat scan
and private-chat round trip are not verified** in this environment. See
[Verification status](#verification-status).

> AGT-138 adds a Node-native QQ / WeChat transport and makes it the default
> (`CLOUD_AGENT_IM_TRANSPORT=native`). The sidecar described here remains
> selectable with `CLOUD_AGENT_IM_TRANSPORT=octop` and is not removed. See
> [agt-138-native-im.md](agt-138-native-im.md).

## What this adds

The existing IM binding framework from AGT-129 (account-scoped binding records
under the shared state directory, Web `/im` page, unbound guidance, immediate
unbind) is extended with two QR platforms:

| Platform id | Label | Binding transport |
| --- | --- | --- |
| `feishu` | 飞书 | QR app registration via the official SDK; one-time `/bind <token>` remains as fallback (see [im-binding.md](im-binding.md)) |
| `qq` | QQ | Python `octop-gateway` sidecar QR login |
| `wechat` | 微信(iLink) | Python `octop-gateway` sidecar QR login (`weixin` kind) |

The Node runtime does **not** implement any IM protocol. It only:

- calls the sidecar's loopback HTTP API to create/poll a QR task;
- writes the confirmed binding and bot credentials into the existing binding
  store (`im/bindings/<account>/<platform>.json`, `im/credentials/<account>/<platform>.json`,
  both mode `0600`);
- receives signed inbound messages on a separate loopback bridge and routes them
  to the account conversation, returning the answer text for the sidecar to send
  back to the original private chat.

```text
QQ/WeChat user
   │  scan + private message
   ▼
octop-gateway sidecar (Python 3.12, systemd, 127.0.0.1:8795)
   │  signed HTTP (HMAC-SHA256)
   ▼
Cloud Pi inbound bridge (Node, 127.0.0.1:8794)
   │  resolve inbound identity → account
   ▼
conversation / ask runtime → answer
   │  signed HTTP response → sidecar pushes text
   ▼
original IM private chat
```

## Supply chain and license

- Pinned dependency: `octop-gateway==1.0.7` (`deploy/octop-gateway/requirements.txt`),
  installed with `pip install --no-deps` plus four explicitly pinned runtime
  libraries (`aiohttp`, `cryptography`, `httpx`, `pydantic`).
- Source: <https://github.com/TencentCloud/octop-gateway>.
- License: **MIT** (`License: MIT` in the wheel metadata). The dependency is
  isolated in its own virtualenv and process; it is never vendored into the
  Node bundle.
- Python requirement: `>=3.12` (declared by the package).
- Upgrade rule: bump the pin in `requirements.txt`, reinstall in a clean venv,
  complete the live QQ/WeChat regression below, and record the new version and
  license in this document. A silently floating version is not acceptable.

The sidecar imports only the documented public modules:

- `octop_gateway.channels.qq.{QQBotQRLogin, QQConfig, QQChannel}`
- `octop_gateway.channels.weixin.{WeixinQRLogin, WeixinConfig, WeixinAccountConfig, WeixinChannel}`
- `octop_gateway.models.MessageEvent`

No private/custom JSON-RPC framing is implemented.

The 1.0.7 wheel declares Discord, Telegram, Feishu, DingTalk, WeCom, MQTT and
Slack SDKs as *base* dependencies even though its channel subpackages are lazy.
`pip install --no-deps` plus the bridge's small package bootstrap imports only
`octop_gateway.channels.qq`, `octop_gateway.channels.weixin` and
`octop_gateway.models`, so none of those unrelated platform SDKs are installed
on the 2C2G host. The bootstrap is documented in
`deploy/octop-gateway/octop_gateway_bridge.py` (`_install_lazy_octop_package`).
Adding an extra channel means adding its real dependency explicitly to
`requirements.txt`, not installing the full metadata set.

## Configuration

Node (`agent.env`, names only; values never committed):

```sh
CLOUD_AGENT_OCTOP_URL=http://127.0.0.1:8795
CLOUD_AGENT_OCTOP_SECRET=<shared local secret, >=16 chars>
CLOUD_AGENT_OCTOP_BRIDGE_HOST=127.0.0.1   # optional, default loopback
CLOUD_AGENT_OCTOP_BRIDGE_PORT=8794        # optional, default 8794
CLOUD_AGENT_OCTOP_UNIT=cloud-pi-octop-gateway              # optional
CLOUD_AGENT_OCTOP_WAKE_FILE=/var/lib/cloud-pi/state/im/octop-sidecar.wake
CLOUD_AGENT_IM_QR_TTL_MS=600000           # optional
```

Sidecar (`octop-gateway.env`, mode `0600`):

```sh
OCTOP_BRIDGE_HOST=127.0.0.1
OCTOP_BRIDGE_PORT=8795
OCTOP_BRIDGE_SECRET=<same value as CLOUD_AGENT_OCTOP_SECRET>
OCTOP_NODE_BRIDGE_URL=http://127.0.0.1:8794
OCTOP_STATE_DIR=/var/lib/cloud-pi/octop-gateway
```

Leaving `CLOUD_AGENT_OCTOP_URL` unset disables QQ/WeChat binding and the bridge;
Feishu behavior is unchanged.

## Install (host, not Docker)

```sh
# 1. Dedicated unprivileged user and directories.
sudo useradd --system --home /opt/cloud-pi/octop-gateway --shell /usr/sbin/nologin cloud-pi-octop
sudo install -d -o cloud-pi-octop -g cloud-pi-octop -m 0750 /opt/cloud-pi/octop-gateway
sudo install -d -o cloud-pi-octop -g cloud-pi-octop -m 0700 /var/lib/cloud-pi/octop-gateway
sudo install -d -o root -g cloud-pi-octop -m 0750 /opt/cloud-pi/secrets

# 2. Copy the reviewed sidecar files and lock file.
sudo cp deploy/octop-gateway/octop_gateway_bridge.py /opt/cloud-pi/octop-gateway/
sudo cp deploy/octop-gateway/requirements.txt /opt/cloud-pi/octop-gateway/
sudo chown -R cloud-pi-octop:cloud-pi-octop /opt/cloud-pi/octop-gateway

# 3. Locked Python 3.12 virtualenv.
sudo -u cloud-pi-octop python3.12 -m venv /opt/cloud-pi/octop-gateway/.venv
# --no-deps is required: see "Supply chain and license" above. Install on a
# build host and copy the venv/artifacts; do not build on the 2C2G production host.
sudo -u cloud-pi-octop /opt/cloud-pi/octop-gateway/.venv/bin/pip install \
  --no-deps -r /opt/cloud-pi/octop-gateway/requirements.txt

# 4. Private env file, mode 0600, same secret as Cloud Pi's agent.env.
sudo install -o root -g cloud-pi-octop -m 0640 \
  deploy/octop-gateway/octop-gateway.env.example /opt/cloud-pi/secrets/octop-gateway.env
sudo editor /opt/cloud-pi/secrets/octop-gateway.env

# 5. systemd unit (resource caps + restart + hardening).
sudo install -m 0644 deploy/octop-gateway/cloud-pi-octop-gateway.service \
  /etc/systemd/system/cloud-pi-octop-gateway.service
sudo systemctl daemon-reload
sudo systemctl enable cloud-pi-octop-gateway
```

The unit is **not** enabled with `--now` on a host without a binding:
`ConditionPathExists` deliberately skips it. Cloud Pi creates the wake marker
and asks systemd to start the unit when the user requests a QR code, then stops
it after the last QQ/WeChat binding is removed. Grant only those two actions:

```sh
# /etc/sudoers.d/cloud-pi-octop (validate with visudo -c)
cloud-pi-agent ALL=(root) NOPASSWD: /usr/bin/systemctl start cloud-pi-octop-gateway, /usr/bin/systemctl stop cloud-pi-octop-gateway
```

If the Node service runs as a different user, substitute it. Do not grant a
general `systemctl` wildcard.

## Memory and no-binding residency (required)

The host is 2C2G with **no swap**, so the sidecar has both a throttle and a hard
ceiling. It must not be resident when no QQ/WeChat binding exists.

```sh
systemctl show cloud-pi-octop-gateway -p MemoryHigh -p MemoryMax -p MemoryCurrent -p Restart
# Expect MemoryHigh=167772160 (160M), MemoryMax=209715200 (200M), Restart=on-failure.

free -m
# Record total/used/available before and after starting the sidecar.

# With no binding: the unit is skipped and no Python process is running.
systemctl is-active cloud-pi-octop-gateway      # inactive
ps -eo pid,rss,cmd | grep -F octop_gateway_bridge.py | grep -v grep || echo "no sidecar process"

# While a QR session is open (wake marker exists), or after a binding:
systemctl show cloud-pi-octop-gateway -p MemoryCurrent
ps -eo pid,rss,cmd | grep -F octop_gateway_bridge.py | grep -v grep
```

Acceptance evidence must include the `systemctl show` output, `free -m`, and
the no-process `ps` output taken when no QQ/WeChat binding exists. Do not
attach a successful `ps` from a host that still has a binding.

## Loopback evidence (required)

```sh
ss -lntp | grep -E ':(8794|8795|8787)\b'
# Expect 127.0.0.1:8795 (sidecar), 127.0.0.1:8794 (Node bridge).
# A 0.0.0.0 / [::] listener is a failure; stop and fix before proceeding.

curl -fsS http://127.0.0.1:8795/v1/health
# {"ok":true,"data":{"status":"ok","channels":N}}
```

Caddy must never proxy `8794` or `8795`. The owner gateway forwards only the
enumerated `/v1/*` management routes; the inbound bridge is a separate listener
and is not reachable through it.

## Restart recovery

The sidecar persists one `0600` restore record per bound bot under
`OCTOP_STATE_DIR/channels/` and reconnects those channels on startup. The
systemd condition treats any `channels/*.json` record as a reason to start, so
an existing binding recovers after reboot without the wake marker. Cloud Pi
persists the account binding and its own credential copy under
`CLOUD_AGENT_STATE_DIR/im/`. The binding survives both process restarts.

```sh
sudo systemctl restart cloud-pi-octop-gateway
curl -fsS http://127.0.0.1:8795/v1/health       # channels back to the previous count
# Then send one real private message and verify it still reaches the account.
```

If a stored credential is rejected, the sidecar posts `/v1/channels/invalid`
to the Node bridge, the binding is marked `invalid`, inbound routing stops, and
the Web page shows “需重新扫码”.

## Unbind and credential loss

- `DELETE /v1/im/bindings/<platform>` removes the binding, index entry,
  credential copy and QR session, and asks the sidecar to stop that channel.
  Local removal is authoritative; unbinding takes effect even if the sidecar is
  unreachable.
- The sidecar reports a rejected credential (for example a failed restore) through
  `/v1/channels/invalid`; the binding becomes `invalid` (visible in
  `/v1/im/bindings` and the Web page), stops routing immediately and requires a
  new scan. Automatic detection of a live platform kick depends on the upstream
  octop-gateway channel behavior and remains **unverified** without real bot
  qualification.

## Isolation and credential handling

- One binding per account/platform. A reverse index maps
  `sha256(externalUserId)` → account for inbound routing.
- Another account scanning with an already-bound IM identity receives
  `identity_already_bound`; the identity is never silently moved.
- The Web binding view returns only a masked external user id. Bot secrets and
  tokens are never returned by the list/token/QR APIs, never logged, and never
  placed in commits or fixtures.
- Unbound senders receive binding guidance only; the model is never called.

## Rollback

1. `sudo systemctl disable --now cloud-pi-octop-gateway`.
2. Remove `CLOUD_AGENT_OCTOP_URL` (and optionally the other `CLOUD_AGENT_OCTOP_*`
   values) from Cloud Pi's private env file and restart Cloud Pi. Feishu binding
   and existing conversations continue to work.
3. Keep `/var/lib/cloud-pi/octop-gateway` and the `im/` state directory for
   audit; do not delete user bindings as part of a rollback.
4. To return to the previous sidecar version, reinstall the prior
   `requirements.txt` pin in the venv before starting the unit again.
5. If a bot credential may have leaked, unbind the platform first, then revoke
   the bot credential in the platform console; never paste it into an Issue.

## Verification status

| Claim | Evidence in this change | Status |
| --- | --- | --- |
| QR state machine `pending/scanned/success/expired/failed` | `tests/agt-133-octop-binding.test.mjs` | Verified with deterministic sidecar double |
| Credentials persisted as `0600`, never in API view | same test (mode + serialized response assertions) | Verified locally |
| Unbound senders refused without model call | same test | Verified locally |
| Two accounts isolated; unbind stops answers | same test | Verified locally |
| Kicked/expired credential visible and stops routing | same test (Node invalid path) | Verified locally; automatic detection of a live platform kick is **unverified** |
| Signed loopback inbound bridge rejects unsigned/stale requests | same test | Verified locally |
| Sidecar listens only on loopback | systemd/env configuration + `ss` command above | **Unverified live** — requires deployment |
| Real QQ scan + private-chat round trip | — | **Unverified**: no QQ bot qualification in this environment |
| Real WeChat iLink scan + private-chat round trip | — | **Unverified**: no WeChat bot qualification in this environment |
| Sidecar restart restores channels | implementation + restart command | **Unverified live** — requires deployment |
| Sidecar is capped at `MemoryHigh=160M` / `MemoryMax=200M` | systemd unit + `systemctl show` command | **Unverified live** — requires deployment |
| No sidecar process when no QQ/WeChat binding exists | `ConditionPathExists` + on-demand start/stop + `ps` command | **Unverified live** — requires deployment |
| Only QQ/Weixin Python dependencies installed | fresh venv: `pip install --no-deps -r requirements.txt` then import the bridge | Verified locally; record `pip list` on the host |

### Steps to complete the unverified items

1. Obtain platform qualification for a QQ bot and/or WeChat iLink bot. The
   credential belongs to the bot owner; the person scanning binds their own IM
   identity to their Mira account.
2. Deploy the sidecar per above, then run `ss -lntp` and attach the output.
3. QQ: open `/im`, click “生成二维码” under QQ, scan in mobile QQ, confirm the
   page reaches 已绑定. Send a private message to the bot; record the sanitized
   message id and timestamp and the Pi answer. Click 解绑 and confirm the next
   message only receives binding guidance.
4. WeChat: repeat with the iLink bot. If qualification is unavailable, record
   “未验证 + blocked on WeChat qualification” rather than inventing success.
5. Restart the sidecar, confirm `/v1/health` channel count, and repeat one
   private-message round trip. Attach the sanitized evidence.

Do not fabricate screenshots, QR success, or message ids. An offline test is
evidence for the Node state machine only, not for live platform issuance.
