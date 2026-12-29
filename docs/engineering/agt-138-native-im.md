# AGT-138 — Native Node QQ / WeChat (iLink) transport

The [application](../../src/app.mjs) selects the native transport by default.
CI covers synthetic interactions. A live QR scan and private-chat round trip
require separate [verification](#verification-status).

## What this adds

AGT-133 bound QQ / WeChat through a Python `octop-gateway` sidecar. This card
adds an in-process Node transport and makes it the default; the sidecar path is
kept as an explicit fallback.

| Platform | QR login | Private text |
| --- | --- | --- |
| `qq` | `@tencent-connect/qqbot-connector` `startQrConnect` | `@tencent-connect/qqbot-nodejs` `QQBot` WebSocket, C2C text and group @ text |
| `wechat` | iLink `get_bot_qrcode` / `get_qrcode_status` | iLink `getupdates` / `sendmessage`, text only |

```text
Web /im ── POST /v1/im/bindings/qr ──► bindings.mjs
                                          │ native transport
                ┌─────────────────────────┴────────────────────────┐
                ▼                                                  ▼
       qq.mjs (connector callbacks)                    weixin.mjs (iLink HTTP)
                │                                                  │
                └──────────────► binding store ◄───────────────────┘
                                          │
                         native/channel.mjs (one worker per binding)
                                          │  binding-turn.mjs
                                          ▼
                              account conversation + model answer
                                          │
                                          ▼
                              original IM private chat (reply)
```

## Web QR rendering

Both QR endpoints return `qrcodeUrl` and, when the platform already supplies an
image, an optional `qrcodeImageUrl`. The Web client renders `qrcodeUrl` in-page
with `qrcode.react` (`QRCodeSVG`); it no longer falls back to an external
`target="_blank"` link. An expired QR keeps its status text and the
"重新生成二维码" action, so the page can request a fresh code without leaving the
manager.

## Transport selection

```sh
CLOUD_AGENT_IM_TRANSPORT=native   # default
CLOUD_AGENT_IM_TRANSPORT=octop    # legacy Python sidecar
```

`native` starts **no Python process**. `octop` keeps the AGT-133 sidecar,
systemd wake marker and signed loopback bridge unchanged. Selecting a transport
whose client is missing fails as `not_configured`; it does not silently fall
back to the other transport.

## Failure codes

`startQrBind` / `pollQrBind` surface the three product-level categories:

| Code | Meaning |
| --- | --- |
| `not_configured` | native dependency/config missing, or a disallowed base URL |
| `unreachable` | network/timeout talking to the platform |
| `upstream_rejected` | platform rejected the request, or returned invalid/redirected data |

The legacy `sidecar_*` codes are unchanged for the `octop` path.

## Security boundaries

- The WeChat iLink base URL **must** be `https://ilinkai.weixin.qq.com/`
  (default port, no credentials). A server-returned `baseurl` or
  `redirect_host` outside that host is rejected as `upstream_rejected`, so an
  upstream response cannot redirect the client to an arbitrary origin (SSRF).
- QR sessions are account-scoped. `bindings.mjs` still owns binding and
  `0600` credential writes; the native transport never writes files.
- Private chat uses the account from the persisted binding. The
  [native receiver](../../src/im/native/channel.mjs) checks that a QQ C2C or
  WeChat sender matches the bound external user. A missing or mismatched
  identity is dropped before any conversation access, model call or reply.
  See the [sender tests](../../tests/agt-140-native-sender-authz.test.mjs).
- QQ handles C2C text and group messages that explicitly @ the bot. Group
  replies use a stateless, tool-free runner: they never read or write the bound
  account conversation, memory, tools or credentials, and `@` gate failures,
  non-`@` group messages and bot-authored messages are ignored. When the QQ
  group "all messages" scope is enabled, the process keeps a bounded in-memory
  window (latest 30 entries / 4000 chars per group) of live group text and
  passes it as untrusted context on the next @ turn. It is process-local and
  cannot fetch platform history from before the bot was connected or while it
  was offline. WeChat stays C2C text only. Files, images, voice, streaming and
  channel/guild messages remain out of scope.

## Dependency and license notes

Pinned exact versions in `package.json`:

| Package | Version | License (npm metadata) | Use |
| --- | --- | --- | --- |
| `@tencent-connect/qqbot-connector` | `1.2.0` | `UNLICENSED` | official QQ QR login only |
| `@tencent-connect/qqbot-nodejs` | `1.1.0` | `MIT` (package ships `LICENSE`) | official QQ C2C messaging |

The connector is the package named by the work item and is used only through
its documented `startQrConnect` callback API; it is not vendored. Its npm
metadata says `UNLICENSED`, so redistribution/legal confirmation is a follow-up
for the maintainer before any public distribution. The messaging SDK is MIT and
its optional voice peers (`silk-wasm`, `mpg123-decoder`) are not required for
text. No personal-account reverse-engineering protocol is used; WeChat goes
through the documented iLink bot endpoints.

## Verification status

Automated (`npm run test:native`):

- transport selection defaults to `native`; explicit `octop` still uses the
  injected sidecar client;
- QQ connector callbacks map to pending/success/expired/failed and produce a
  `0600` credential record;
- iLink wait/scaned/confirmed/expired mapping, host allowlist, redirect
  rejection, `unreachable` vs `upstream_rejected`;
- one native worker per binding routes QQ C2C and WeChat text through the real
  account conversation and stops on unbind.

Web client (`web/`): `npm run typecheck` and `npm run build` pass. The `/im`
manager renders `qrcodeUrl` in-page with `QRCodeSVG` and no longer emits a
`target="_blank"` link for the QQ / WeChat QR.

Not verified here (requires real credentials, a real phone scan and a browser):

- an in-browser screenshot of the scannable QR and masked binding records;
- real QQ / WeChat QR scans and a real private-chat question/answer round trip;
- the same flow with the Python sidecar stopped on a real host;
- Sonar new-code duplication (the Sonar gate runs in trusted CI, not here).

Those must be recorded on the target host before the work item is accepted; the
fixture tests and a local Web build are not evidence of real provider
integration or production deployment.
