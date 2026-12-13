#!/usr/bin/env python3
"""Loopback octop-gateway sidecar for Cloud Pi (AGT-133).

This process is the only component that speaks a QQ / WeChat IM protocol. It is
deliberately small and separate from the Node runtime:

  * it binds only to a literal loopback address;
  * every control request from Node and every inbound-message call to Node is
    HMAC-SHA256 signed with one shared local secret;
  * it never logs a bot token, app secret, QR task secret or message body;
  * QR credentials are persisted only in a 0600 file under OCTOP_STATE_DIR.

Endpoints (all signed except GET /v1/health):

  POST /v1/qr/<kind>                 create a QR binding task
  POST /v1/qr/<kind>/poll            poll a task; returns credentials once
  POST /v1/channels/disconnect       stop/forget one bound bot channel
  GET  /v1/health

Inbound messages are forwarded to the Node bridge at OCTOP_NODE_BRIDGE_URL and
the returned text is sent back to the originating private chat.

Run with the locked dependency from deploy/octop-gateway/requirements.txt:
    python3.12 -m venv .venv
    .venv/bin/pip install -r deploy/octop-gateway/requirements.txt
    OCTOP_BRIDGE_SECRET=... OCTOP_NODE_BRIDGE_URL=http://127.0.0.1:8794 \
      .venv/bin/python deploy/octop-gateway/octop_gateway_bridge.py
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import importlib.util
import json
import logging
import os
import re
import sys
import time
import types
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from aiohttp import ClientSession, ClientTimeout, web


def _install_lazy_octop_package() -> None:
    """Import only the QQ/Weixin modules without the eager top-level package.

    ``octop_gateway/__init__.py`` in 1.0.7 imports Discord, Slack and WhatsApp
    SDKs at module load, which would force their dependencies onto this
    QQ/WeChat-only sidecar. The channel subpackages themselves are lazy, so a
    package stub with the real search path lets us import exactly what we use.
    """
    if "octop_gateway" in sys.modules:
        return
    spec = importlib.util.find_spec("octop_gateway")
    if spec is None or spec.submodule_search_locations is None:
        raise ImportError("octop-gateway is not installed")
    package = types.ModuleType("octop_gateway")
    package.__path__ = list(spec.submodule_search_locations)
    sys.modules["octop_gateway"] = package


_install_lazy_octop_package()

from octop_gateway.channels.qq import (  # noqa: E402 - after package bootstrap
    QQBotQRCredentials,
    QQBotQRLogin,
    QQChannel,
    QQConfig,
)
from octop_gateway.channels.weixin import (  # noqa: E402 - after package bootstrap
    WeixinAccountConfig,
    WeixinChannel,
    WeixinConfig,
    WeixinQRLogin,
)
from octop_gateway.models import MessageEvent  # noqa: E402 - after package bootstrap

logger = logging.getLogger("octop_gateway_bridge")

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1"})
MAX_BODY = 64 * 1024
MAX_SKEW_S = 300
SIDECAR_KIND = frozenset({"qq", "weixin"})
MASKABLE = re.compile(r"[A-Za-z0-9._:@-]{1,200}")


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _sign(secret: str, timestamp: str, method: str, path: str, body: str) -> str:
    material = f"{timestamp}\n{method.upper()}\n{path}\n{body}".encode()
    return hmac.new(secret.encode(), material, hashlib.sha256).hexdigest()


def _verify(secret: str, headers: Any, method: str, path: str, body: str) -> bool:
    timestamp = _text(headers.get("X-Octop-Timestamp"))
    signature = _text(headers.get("X-Octop-Signature"))
    if not re.fullmatch(r"\d{1,16}", timestamp) or not re.fullmatch(r"[a-fA-F0-9]{64}", signature):
        return False
    if abs(time.time() - int(timestamp)) > MAX_SKEW_S:
        return False
    return hmac.compare_digest(_sign(secret, timestamp, method, path, body), signature)


class ConfigError(RuntimeError):
    pass


@dataclass
class Config:
    host: str
    port: int
    secret: str
    node_bridge_url: str
    state_dir: Path
    weixin_qr_timeout_s: float = 480.0

    @classmethod
    def from_env(cls) -> "Config":
        host = _text(os.environ.get("OCTOP_BRIDGE_HOST")) or "127.0.0.1"
        if host not in LOOPBACK_HOSTS:
            raise ConfigError("OCTOP_BRIDGE_HOST must be a literal loopback address")
        port = int(_text(os.environ.get("OCTOP_BRIDGE_PORT")) or "8795")
        if not 0 <= port <= 65535:
            raise ConfigError("OCTOP_BRIDGE_PORT must be between 0 and 65535")
        secret = _text(os.environ.get("OCTOP_BRIDGE_SECRET"))
        if len(secret) < 16:
            raise ConfigError("OCTOP_BRIDGE_SECRET must be at least 16 characters")
        node_bridge_url = _text(os.environ.get("OCTOP_NODE_BRIDGE_URL"))
        if not node_bridge_url.startswith("http://127.0.0.1:"):
            raise ConfigError("OCTOP_NODE_BRIDGE_URL must be a loopback http URL")
        state_dir = Path(_text(os.environ.get("OCTOP_STATE_DIR")) or "/var/lib/cloud-pi/octop-gateway")
        timeout = float(_text(os.environ.get("OCTOP_WEIXIN_QR_TIMEOUT_S")) or "480")
        return cls(
            host=host,
            port=port,
            secret=secret,
            node_bridge_url=node_bridge_url.rstrip("/"),
            state_dir=state_dir,
            weixin_qr_timeout_s=timeout,
        )


@dataclass
class QrTask:
    platform: str
    task_id: str
    qrcode_url: str
    qrcode_image_url: str | None = None
    login: Any = None
    qrcode: str | None = None
    status: str = "pending"
    credentials: dict[str, Any] | None = None
    external_user_id: str | None = None
    error: str | None = None
    created_at: float = field(default_factory=time.time)
    waiter: asyncio.Task[None] | None = None

    def public(self) -> dict[str, Any]:
        return {
            "taskId": self.task_id,
            "status": self.status,
            "qrcodeUrl": self.qrcode_url,
            "qrcodeImageUrl": self.qrcode_image_url,
            "error": self.error,
        }


class Bridge:
    def __init__(self, config: Config) -> None:
        self.config = config
        self.tasks: dict[str, QrTask] = {}
        self.channels: dict[str, Any] = {}
        self.channel_records: dict[str, dict[str, Any]] = {}
        self._session: ClientSession | None = None

    # ── shared helpers ──────────────────────────────────────────────────────

    async def _http(self) -> ClientSession:
        if self._session is None or self._session.closed:
            self._session = ClientSession(timeout=ClientTimeout(total=30))
        return self._session

    async def _post_node(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        body = json.dumps(payload, separators=(",", ":"))
        timestamp = str(int(time.time()))
        signature = _sign(self.config.secret, timestamp, "POST", path, body)
        session = await self._http()
        async with session.post(
            f"{self.config.node_bridge_url}{path}",
            data=body,
            headers={
                "content-type": "application/json",
                "x-octop-timestamp": timestamp,
                "x-octop-signature": signature,
            },
        ) as response:
            raw = await response.text()
            if response.status != 200:
                logger.warning("node bridge %s -> %s", path, response.status)
                return {}
            try:
                parsed = json.loads(raw)
            except ValueError:
                return {}
            return parsed.get("data") if isinstance(parsed, dict) and parsed.get("ok") is True else {}

    def _channel_key(self, platform: str, credentials: dict[str, Any]) -> str:
        if platform == "qq":
            return _text(credentials.get("appId"))
        return _text(credentials.get("accountId"))

    def _channel_path(self, platform: str, key: str) -> Path:
        digest = hashlib.sha256(f"{platform}:{key}".encode()).hexdigest()[:24]
        return self.config.state_dir / "channels" / f"{platform}-{digest}.json"

    def _persist_channel(self, platform: str, external_user_id: str, credentials: dict[str, Any]) -> None:
        key = self._channel_key(platform, credentials)
        if not key:
            raise RuntimeError("missing channel key")
        path = self._channel_path(platform, key)
        path.parent.mkdir(parents=True, exist_ok=True)
        record = {
            "version": 1,
            "platform": platform,
            "botKey": key,
            "externalUserId": external_user_id,
            "credentials": credentials,
        }
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(record) + "\n", encoding="utf-8")
        tmp.chmod(0o600)
        tmp.replace(path)

    # ── channel lifecycle ───────────────────────────────────────────────────

    def _processor(self, platform: str):
        async def process(message):
            metadata = message.metadata or {}
            subject = message.channel_subject
            # Account binding is private-chat only. Group messages are never
            # routed to an account and never receive binding guidance here.
            if platform == "qq" and metadata.get("chat_type") == "group":
                return
            external_user_id = _text(
                metadata.get("user_openid")
                or metadata.get("from_user_id")
                or metadata.get("sender_id")
                or (subject.subject_id if subject else "")
            )
            text = message.text
            if not external_user_id or not text.strip():
                return
            data = await self._post_node(
                "/v1/inbound",
                {"platform": platform, "externalUserId": external_user_id, "text": text},
            )
            reply = _text(data.get("text"))
            if reply:
                yield MessageEvent.text(reply)

        return process

    async def start_channel(self, platform: str, external_user_id: str, credentials: dict[str, Any]) -> None:
        key = self._channel_key(platform, credentials)
        if not key:
            raise RuntimeError("missing channel key")
        record_key = f"{platform}:{key}"
        if record_key in self.channels:
            return
        if platform == "qq":
            config = QQConfig.from_qr_credentials(
                QQBotQRCredentials(
                    app_id=credentials["appId"],
                    app_secret=credentials["secret"],
                    user_openid=credentials.get("userOpenId"),
                )
            )
            channel = QQChannel(self._processor("qq"), config=config)
        else:
            config = WeixinConfig(
                accounts=[
                    WeixinAccountConfig(
                        account_id=credentials["accountId"],
                        token=credentials["botToken"],
                        base_url=credentials["baseUrl"],
                    )
                ]
            )
            channel = WeixinChannel(self._processor("weixin"), config=config)
        await channel.start()
        self.channels[record_key] = channel
        self.channel_records[record_key] = {
            "platform": platform,
            "externalUserId": external_user_id,
            "credentials": credentials,
        }
        self._persist_channel(platform, external_user_id, credentials)
        logger.info("channel started: platform=%s", platform)

    async def stop_channel(self, platform: str, key: str) -> bool:
        record_key = f"{platform}:{key}"
        channel = self.channels.pop(record_key, None)
        self.channel_records.pop(record_key, None)
        if channel is not None:
            try:
                await channel.stop()
            except Exception:  # noqa: BLE001 - best effort shutdown
                logger.warning("channel stop failed: platform=%s", platform)
        path = self._channel_path(platform, key)
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        return channel is not None

    async def disconnect(self, platform: str, external_user_id: str, key: str = "") -> bool:
        key = key or self._find_key(platform, external_user_id)
        if not key:
            return False
        return await self.stop_channel(platform, key)

    def _find_key(self, platform: str, external_user_id: str) -> str:
        for record in self.channel_records.values():
            if record["platform"] == platform and record["externalUserId"] == external_user_id:
                return self._channel_key(platform, record["credentials"])
        return ""

    async def restore_channels(self) -> None:
        directory = self.config.state_dir / "channels"
        if not directory.is_dir():
            return
        for path in sorted(directory.glob("*.json")):
            record: dict[str, Any] = {}
            try:
                record = json.loads(path.read_text(encoding="utf-8"))
                platform = record.get("platform")
                credentials = record.get("credentials") or {}
                external_user_id = record.get("externalUserId") or ""
                if platform not in SIDECAR_KIND or not external_user_id:
                    raise ValueError("malformed channel record")
                await self.start_channel(platform, external_user_id, credentials)
            except Exception:  # noqa: BLE001 - one bad record must not stop the rest
                logger.warning("channel restore failed: %s", path.name)
                try:
                    path.unlink()
                except OSError:
                    pass
                try:
                    await self._post_node(
                        "/v1/channels/invalid",
                        {"platform": record.get("platform", ""), "externalUserId": external_user_id, "reason": "restore_failed"},
                    )
                except Exception:  # noqa: BLE001
                    pass

    async def close(self) -> None:
        for platform in ("qq", "weixin"):
            for key in [k.split(":", 1)[1] for k in list(self.channels) if k.startswith(f"{platform}:")]:
                await self.stop_channel(platform, key)
        if self._session and not self._session.closed:
            await self._session.close()

    # ── QR tasks ────────────────────────────────────────────────────────────

    async def create_qr(self, kind: str) -> QrTask:
        if kind == "qq":
            login = QQBotQRLogin()
            response = await login.fetch_qr_code()
            task = QrTask(
                platform="qq",
                task_id=response.task_id,
                qrcode_url=response.qrcode_url,
                login=login,
            )
            self.tasks[task.task_id] = task
            return task

        login = WeixinQRLogin()
        response = await login.fetch_qr_code()
        task = QrTask(
            platform="weixin",
            task_id=response.qrcode,
            qrcode_url=response.qrcode_img_content,
            qrcode_image_url=response.qrcode_img_content,
            login=login,
            qrcode=response.qrcode,
        )
        task.waiter = asyncio.create_task(self._await_weixin(task))
        self.tasks[task.task_id] = task
        return task

    async def _await_weixin(self, task: QrTask) -> None:
        def on_scanned() -> None:
            if task.status == "pending":
                task.status = "scanned"

        try:
            result = await task.login.wait_for_login(
                task.qrcode,
                timeout_s=self.config.weixin_qr_timeout_s,
                on_scanned=on_scanned,
            )
        except Exception:  # noqa: BLE001 - never surface transport detail
            task.status = "failed"
            task.error = "qr_failed"
            return
        if not result.connected:
            task.status = "expired" if "expired" in (result.message or "").lower() else "failed"
            task.error = None if task.status == "expired" else "qr_failed"
            return
        if not result.user_id:
            # The iLink scanner identity is the only safe inbound routing key.
            task.status = "failed"
            task.error = "missing_user_id"
            return
        task.external_user_id = result.user_id
        task.credentials = {
            "accountId": result.account_id,
            "botToken": result.bot_token,
            "baseUrl": result.base_url,
            "userId": result.user_id,
        }
        await self._finish_success(task)

    async def poll_qr(self, kind: str, task_id: str) -> dict[str, Any]:
        task = self.tasks.get(task_id)
        if task is None or task.platform != kind:
            raise KeyError(task_id)
        if task.platform == "qq" and task.status in {"pending", "scanned"}:
            result = await task.login.poll(task.task_id)
            if result.status == "success" and result.credentials:
                credential = result.credentials[0]
                if not credential.user_openid:
                    # Without the scanner's openid, inbound routing cannot
                    # distinguish this private chat from any other user.
                    task.status = "failed"
                    task.error = "missing_user_openid"
                    return
                task.external_user_id = credential.user_openid
                task.credentials = {
                    "appId": credential.app_id,
                    "appSecret": credential.app_secret,
                    "userOpenId": credential.user_openid,
                }
                await self._finish_success(task)
            elif result.status == "expired":
                task.status = "expired"
        if task.status == "success" and task.credentials:
            return {
                **task.public(),
                "credentials": task.credentials,
                "externalUserId": task.external_user_id,
            }
        return task.public()

    async def _finish_success(self, task: QrTask) -> None:
        if task.status == "success":
            return
        try:
            await self.start_channel(task.platform, task.external_user_id or "", task.credentials or {})
        except Exception:  # noqa: BLE001 - do not bind an unusable credential
            logger.warning("channel start after QR failed: platform=%s", task.platform)
            task.status = "failed"
            task.error = "channel_start_failed"
            return
        task.status = "success"


def _json(data: dict[str, Any], status: int = 200) -> web.Response:
    return web.json_response({"ok": status < 400, "data": data}, status=status)


def create_app(bridge: Bridge) -> web.Application:
    app = web.Application(client_max_size=MAX_BODY)

    async def signed(request: web.Request) -> tuple[dict[str, Any] | None, web.Response | None]:
        body = await request.text()
        if not _verify(bridge.config.secret, request.headers, request.method, request.path, body):
            return None, web.json_response({"ok": False, "error": {"code": "unauthenticated"}}, status=401)
        if not body:
            return {}, None
        try:
            parsed = json.loads(body)
        except ValueError:
            return None, web.json_response({"ok": False, "error": {"code": "invalid_request"}}, status=400)
        if not isinstance(parsed, dict):
            return None, web.json_response({"ok": False, "error": {"code": "invalid_request"}}, status=400)
        return parsed, None

    async def health(_: web.Request) -> web.Response:
        return _json({"status": "ok", "channels": len(bridge.channels)})

    async def create_qr(request: web.Request) -> web.Response:
        kind = request.match_info["kind"]
        if kind not in SIDECAR_KIND:
            return web.json_response({"ok": False, "error": {"code": "unsupported_platform"}}, status=400)
        _, error = await signed(request)
        if error is not None:
            return error
        try:
            task = await bridge.create_qr(kind)
        except Exception:  # noqa: BLE001 - transport detail is not caller-safe
            logger.warning("QR create failed: kind=%s", kind)
            return web.json_response({"ok": False, "error": {"code": "qr_failed"}}, status=502)
        return _json(task.public())

    async def poll_qr(request: web.Request) -> web.Response:
        kind = request.match_info["kind"]
        if kind not in SIDECAR_KIND:
            return web.json_response({"ok": False, "error": {"code": "unsupported_platform"}}, status=400)
        body, error = await signed(request)
        if error is not None:
            return error
        task_id = _text((body or {}).get("taskId"))
        if not task_id:
            return web.json_response({"ok": False, "error": {"code": "invalid_request"}}, status=400)
        try:
            result = await bridge.poll_qr(kind, task_id)
        except KeyError:
            return web.json_response({"ok": False, "error": {"code": "qr_not_found"}}, status=404)
        except Exception:  # noqa: BLE001
            logger.warning("QR poll failed: kind=%s", kind)
            return web.json_response({"ok": False, "error": {"code": "qr_failed"}}, status=502)
        return _json(result)

    async def disconnect(request: web.Request) -> web.Response:
        body, error = await signed(request)
        if error is not None:
            return error
        payload = body or {}
        kind = _text(payload.get("platform"))
        if kind not in SIDECAR_KIND:
            return web.json_response({"ok": False, "error": {"code": "unsupported_platform"}}, status=400)
        external_user_id = _text(payload.get("externalUserId"))
        # The Node side sends the scanner identity; a Mira account id is not a
        # sidecar channel key, so it is deliberately ignored here.
        removed = await bridge.disconnect(kind, external_user_id)
        return _json({"disconnected": removed})

    app.router.add_get("/v1/health", health)
    app.router.add_post("/v1/qr/{kind}", create_qr)
    app.router.add_post("/v1/qr/{kind}/poll", poll_qr)
    app.router.add_post("/v1/channels/disconnect", disconnect)
    return app


async def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        config = Config.from_env()
    except (ConfigError, ValueError) as error:
        logger.error("configuration error: %s", error)
        return 2
    bridge = Bridge(config)
    await bridge.restore_channels()
    app = create_app(bridge)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, config.host, config.port)
    await site.start()
    logger.info("octop-gateway bridge listening on %s:%s", config.host, config.port)
    try:
        await asyncio.Event().wait()
    finally:
        await bridge.close()
        await runner.cleanup()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(main()))
    except KeyboardInterrupt:
        sys.exit(0)
