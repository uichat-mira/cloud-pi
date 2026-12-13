# Third-party notice — octop-gateway

- Package: `octop-gateway`
- Locked version: `1.0.7` (see `requirements.txt`)
- Source: <https://github.com/TencentCloud/octop-gateway>
- License: MIT (`License: MIT`, `License-File: LICENSE` in the 1.0.7 wheel metadata)
- Requires Python: `>=3.12`
- Installed into: an isolated virtualenv at `/opt/cloud-pi/octop-gateway/.venv`

The upstream MIT license text is distributed with the installed wheel under its
`licenses/` directory. Do not copy the package into the repository or the Node
bundle; keep the pinned, separately deployed dependency and its license with
the installation.

Upgrade procedure and the regression required before changing the pin are in
[`docs/engineering/agt-133-octop-gateway.md`](../../docs/engineering/agt-133-octop-gateway.md).

## Direct runtime dependencies (installed with `--no-deps`)

| Package | Pinned | License | Source |
| --- | --- | --- | --- |
| `octop-gateway` | `1.0.7` | MIT | <https://github.com/TencentCloud/octop-gateway> |
| `aiohttp` | `3.14.5` | Apache-2.0 | <https://github.com/aio-libs/aiohttp> |
| `cryptography` | `51.0.1` | Apache-2.0 OR BSD-3-Clause | <https://github.com/pyca/cryptography> |
| `httpx` | `0.29.0` | BSD-3-Clause | <https://github.com/encode/httpx> |
| `pydantic` | `2.14.4` | MIT | <https://github.com/pydantic/pydantic> |

`pip install --no-deps` is intentional. The octop-gateway wheel metadata also
names unrelated Discord/Telegram/Feishu/DingTalk/WeCom/MQTT/Slack SDKs; this
sidecar imports only the QQ and Weixin modules through the lazy package
bootstrap, so those packages stay out of the host environment.
