# AGT-108 · Mira ID public application surface

Status: implementation card [#67](https://github.com/uichat-mira/cloud-pi/issues/67).
This page documents the public surface Cloud Pi exposes for Mira ID application
registration. It does not claim OAuth login, an MCP server, approval, merge or
deployment.

## 1. What exists

Cloud Pi now has a deliberately small **public surface** in the owner gateway
(`src/api/owner-gateway.mjs`), separate from the Cloud Auth authenticated
`/v1/*` control plane:

| Method | Public path | Behaviour |
| --- | --- | --- |
| GET | `/.well-known/mira-application` | Forwards to the Agent API and returns the raw, strict Mira application manifest. |
| POST | `/mira/verify-registration` | Forwards `{appId, appSecret}` to the Agent API for constant-time verification. |
| POST | `/mcp` | Deliberate placeholder: `501 { "error": "not_implemented" }`. The manifest advertises this service, but the MCP server is a later card. |

Everything else keeps the existing authentication rule:

- `/v1/ask*` still requires a live Cloud Auth bearer (and is open to any active
  account);
- `/v1/schedules*`, `/v1/runs*`, `/v1/status`, `/v1/health` still require a live
  Cloud Auth bearer, and management routes still require the exact owner account;
- unknown paths still return `404` before any authentication work.

The public paths are a fixed allowlist. Caller input can never select a
`/v1/*` route on the public branch. They have their own fixed-window rate limit
(10 requests/minute per source IP, 60/minute globally by default) and a 1 KiB
request-body cap. Registration verification is therefore bounded even though no
bearer is required. These limits are independent of Cloud Auth session caching.

## 2. Application identity lifecycle

The first start of the unified runtime creates:

```text
${CLOUD_AGENT_STATE_DIR}/app-identity.json
```

containing exactly `{ "appId": "app_…", "appSecret": "…" }`. The file is written
`0600` and its state directory is enforced `0700`. Later starts read the same
file, so restarts and upgrades keep the identity and do not require a new Mira
ID registration.

If an existing file or directory mode does not match `0600`/`0700`, startup logs
a warning and corrects the mode automatically instead of refusing to run. Reason:
the state directory is the only reader and writer, a wrong mode is an operator
mistake rather than a remote exposure, and taking the whole Agent offline would
not make the stored value safer. If the process cannot correct the mode it fails
closed with `app_identity_permissions`.

The identity is never written to source, the image, Git, ordinary logs, the
manifest, or any public claim. Only `appId` is public (it is part of the
manifest). `appSecret` is used only by the registration verification endpoint; it
is not an OAuth secret, URL parameter or runtime credential. Deleting
`app-identity.json` creates a **new** identity on the next start, so the old Mira
ID registration stops matching; back up the state directory if that matters.

## 3. Getting APP_ID and AppSecret after first deployment

1. Start Cloud Pi at least once so the identity file exists. On the documented
   Compose layout the state directory is `/opt/cloud-pi/data/state` on the host
   and `/var/lib/cloud-pi/state` in the container.
2. Read `appId` from the public manifest (safe to share):

   ```sh
   curl -fsS https://pi.6260381.xyz/.well-known/mira-application
   ```

3. Read the secret from the private file. Do this only in a private terminal and
   never paste the value into an Issue, chat, PR, log or fixture:

   ```sh
   sudo cat /opt/cloud-pi/data/state/app-identity.json
   ```

   If the service runs under a dedicated UID instead of root access, read it as
   that UID rather than loosening the file mode.

## 4. Registering in Mira ID

Prerequisites: the `https://pi.6260381.xyz` site must proxy the public paths
above to the owner gateway on `127.0.0.1:8793` (the same gateway that already
serves the Cloud Auth portal bridge). The gateway—not the loopback Agent API on
`8787`—is the only public listener.

In Mira ID **我的应用 → 登记应用**:

1. Enter the exact origin `https://pi.6260381.xyz`.
2. Supply the `appId` and `appSecret` read above.
3. Mira ID fetches `GET https://pi.6260381.xyz/.well-known/mira-application` and
   validates the strict schema: fixed fields only, all URLs on the registered
   origin, and `redirectUris` without query, fragment or wildcard.
4. Mira ID calls `POST https://pi.6260381.xyz/mira/verify-registration` with
   `{appId, appSecret}`. A successful response is exactly
   `200 {"ok":true,"appId":"…"}`. A wrong appId or secret is an indistinguishable
   `401`; missing fields are `400`; rate limiting is `429`.

The manifest declares `projectId: "cloud-pi"`, the `ask` MCP service at
`https://pi.6260381.xyz/mcp`, and the fixed OAuth client/redirect values required
by the registration contract. OAuth login is **not implemented** by this card.

## 5. Known limitation

The manifest advertises `https://pi.6260381.xyz/mcp`, but the MCP server is not
implemented yet. Registration can succeed, but a terminal or client call to that
service endpoint returns `501` from the gateway. This page and the implementing
PR must say so; it must not be presented as a working MCP integration.

## 6. Stored registration state

This repository stores only the local application identity. It does **not** store
whether the application is registered in Mira ID, its Mira ID approval state, or
any Mira ID-issued token. Mira ID owns that registration state; Cloud Pi only
proves possession of the generated credential pair when asked.
