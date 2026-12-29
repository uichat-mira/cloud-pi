"""Exercise a built web client against synthetic in-browser HTTP responses."""
import argparse
import mimetypes
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

DIST = Path(__file__).resolve().parents[2] / "web" / "dist"
ORIGIN = "https://cloud-pi.invalid"
MODEL = {
    "id": "test", "modelId": "test", "name": "Example", "provider": "fake",
    "enabled": True, "isDefault": True, "maxOutputTokens": 512, "contextWindow": 8192,
    "hasApiKey": True, "supportsVision": False,
}


class Fixture:
    def __init__(self):
        self.subject = "Synthetic"
        self.expired = False
        self.logouts = []
        self.changes = []
        self.errors = []

    def serve(self, route):
        req = route.request
        path = urlparse(req.url).path
        if not req.url.startswith(ORIGIN + "/"):
            return route.abort()
        if path == "/oauth/start":
            return route.fulfill(status=302, headers={"Location": "/?login_error=authorization_denied"})
        if path == "/oauth/logout":
            # Let the test observe the UI before the request settles.
            self.logouts.append(route)
            return
        if path == "/oauth/session":
            if self.expired:
                return route.fulfill(status=401, json={"error": "authentication_required"})
            return route.fulfill(
                json={"subject": self.subject},
                headers={"Set-Cookie": f"cloud_pi_csrf=fixture-{self.subject}; Path=/; Secure; SameSite=Lax"},
            )
        if path.startswith("/v1/"):
            if self.expired:
                return route.fulfill(status=401, json={"ok": False, "error": {"code": "unauthorized"}})
            if req.method != "GET":
                self.changes.append((path, req.method, req.post_data_json))
            data = self.response(path, req)
            if data is None:
                self.errors.append("unexpected request " + path)
                return route.fulfill(status=404, body="")
            return route.fulfill(json={"ok": True, "data": data})
        asset = (DIST / (path.lstrip("/") or "index.html")).resolve()
        if not asset.is_relative_to(DIST) or not asset.is_file():
            return route.fulfill(status=404, body="")
        mime = mimetypes.guess_type(asset.name)[0] or "application/octet-stream"
        return route.fulfill(path=asset, content_type=mime)

    def response(self, path, req):
        if path == "/v1/conversations":
            item = {
                "conversationId": self.subject, "title": f"{self.subject} history",
                "updatedAt": "2026-12-01T00:00:00Z", "turnCount": 1,
            }
            return {"conversations": [item], "nextCursor": None}
        if path.startswith("/v1/im/bindings/"):
            feishu = path.startswith("/v1/im/bindings/feishu/")
            platform = "feishu" if feishu else req.post_data_json["platform"]
            return {
                "registrationId": "registration", "taskId": "task", "platform": platform,
                "status": "qr_ready" if feishu else "pending", "expiresAt": "2099-01-01T00:00:00Z",
                "qrcodeUrl": ORIGIN + "/synthetic/" + platform,
            }
        return {
            "/v1/im/bindings": {"platforms": [], "transport": "native", "qr": {"configured": True}},
            "/v1/models": {"models": [MODEL], "defaultModelId": "test"},
            "/v1/models/test": {"model": MODEL},
            "/v1/models/discover": {"models": [{"id": "test/new"}], "count": 1, "truncated": False},
        }.get(path)


def check_models(page, fixture):
    show = page.locator(".prompt-model")
    show.click()
    dialog = page.locator("dialog.model-manager[open]")

    def button(name):
        return dialog.get_by_role("button", name=name, exact=True)

    password = dialog.locator('input[type="password"]')
    button("编辑").click()
    expect(dialog.get_by_text("编辑模型 test", exact=True)).to_be_visible()
    expect(password).to_have_value("")
    dialog.locator(".model-form input").nth(4).fill("12345")
    button("保存修改").click()
    expect(dialog.get_by_role("status").first).to_be_visible()
    path, method, patch = fixture.changes[0]
    assert path == "/v1/models/test" and method == "PATCH"
    assert "apiKey" not in patch and patch["contextWindow"] == 12345
    button("新增模型").click()
    expect(dialog.get_by_role("alert")).to_be_visible()
    dialog.locator(".model-form input").first.fill("https://provider.invalid")
    password.fill("fake")
    button("从服务器获取模型列表").click()
    dialog.locator("select").select_option("test/new")
    button("新增模型").click()
    expect(dialog.get_by_text("模型已新增", exact=False).first).to_be_visible()
    path, method, created = fixture.changes[-1]
    assert path == "/v1/models" and method == "POST" and created["id"] == "test-new"
    expect(password).to_have_value("")
    box = dialog.bounding_box()
    assert box["x"] >= -1 and box["x"] + box["width"] <= page.viewport_size["width"] + 1
    password.fill("never-reuse-this-fixture")
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    show.click()
    expect(password).to_have_value("")
    button("关闭").click()
    expect(dialog).to_be_hidden()
    fixture.expired = True
    show.click()
    expect(page.locator(".auth-shell")).to_be_visible()


def open_account(page, width):
    me = page.get_by_title("我的", exact=True) if width > 800 else page.locator(".tab-item").filter(has_text="我的")
    me.click()


def check_binding_cards(page, width):
    open_account(page, width)
    page.get_by_text("IM 绑定", exact=True).first.click()
    cards = page.locator('section[aria-label="IM 绑定"] .memory-card')
    expect(cards).to_have_count(3)
    for title in ["飞书", "QQ", "微信(iLink)"]:
        card = cards.filter(has=page.get_by_text(title, exact=True))
        card.get_by_role("button", name="生成飞书二维码" if title == "飞书" else "生成二维码", exact=True).click()
        expect(card.locator(".im-qr-wrap svg")).to_be_visible()
        expect(card.get_by_text("等待扫码", exact=False)).to_be_visible()


def check_logout(page, width, fixture):
    history = page.locator(".conversation-title")
    login = page.locator('.auth-shell a[href="/oauth/start"]')
    logout = page.locator(".me-row.danger-row")
    dialog = page.locator("dialog[open]")
    confirm = dialog.get_by_role("button", name="确认退出", exact=True)
    retry = page.get_by_role("button", name="重试退出", exact=True)
    alert = page.locator(".auth-shell").get_by_role("alert")

    def request_logout(button):
        with page.expect_request(ORIGIN + "/oauth/logout"):
            button.click()
        expect(page.locator(".frame")).to_have_count(0)
        expect(login).to_have_count(0)
        assert len(fixture.logouts) == 1
        pending = fixture.logouts.pop()
        assert pending.request.method == "POST"
        assert pending.request.headers.get("x-csrf-token") == f"fixture-{fixture.subject}"
        return pending

    def expect_locked():
        expect(alert).to_contain_text("尚未确认退出")
        expect(retry).to_be_visible()
        expect(login).to_have_count(0)
        expect(page.locator(".frame")).to_have_count(0)
        assert not fixture.logouts

    expect(history).to_have_text(["Synthetic history"])
    page.get_by_label("新会话草稿").fill("unsent synthetic draft")
    open_account(page, width)
    logout.click()
    dialog.get_by_role("button", name="取消", exact=True).click()
    expect(dialog).to_have_count(0)
    expect(logout).to_be_visible()
    assert not fixture.logouts

    other = page.context.new_page()
    other.route("**/*", fixture.serve)
    other.goto(ORIGIN)
    expect(other.locator(".frame")).to_have_count(1)
    logout.click()
    request_logout(confirm).abort("internetdisconnected")
    expect_locked()
    expect(other.locator(".frame")).to_have_count(0)
    expect(other.get_by_role("alert")).to_contain_text("尚未确认退出")
    other.close()
    # The server still has a valid session. Refresh must not reopen its history.
    page.reload()
    expect_locked()
    request_logout(retry).fulfill(status=503, json={"error": "oauth_unavailable"})
    expect_locked()
    pending = request_logout(retry)
    fixture.expired = True
    pending.fulfill(status=204)
    expect(login).to_be_visible()
    page.reload()
    expect(login).to_be_visible()
    expect(page.locator(".frame")).to_have_count(0)

    login.click()
    expect(alert).to_contain_text("取消 Mira ID 授权")
    expect(page).to_have_url(ORIGIN + "/")
    expect(login).to_be_visible()

    # Simulate returning from Mira ID with a different account in the same tab.
    fixture.subject = "Second"
    fixture.expired = False
    page.reload()
    expect(history).to_have_text(["Second history"])
    expect(page.get_by_label("新会话草稿")).to_have_value("")
    open_account(page, width)
    logout.click()
    pending = request_logout(confirm)
    fixture.expired = True
    pending.fulfill(json={"remoteRevoked": False})
    expect(login).to_be_visible()
    expect(alert).to_contain_text("尚未确认 Mira ID")
    expect(retry).to_have_count(0)
    assert not fixture.logouts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", help="Local Chrome/Chromium executable. Defaults to Playwright Chromium.")
    args = parser.parse_args()
    if not (DIST / "index.html").is_file():
        parser.error("Build the web client first with npm --prefix web run build")
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.browser, args=["--disable-background-networking"])
        for width in (1280, 390):
            context = browser.new_context(viewport={"width": width, "height": 850}, service_workers="block")
            try:
                page = context.new_page()
                page.set_default_timeout(5000)
                fixture = Fixture()
                page.on("pageerror", lambda exc: fixture.errors.append(str(exc)))
                page.route("**/*", fixture.serve)
                page.goto(ORIGIN)
                check_binding_cards(page, width)
                page.goto(ORIGIN)
                check_logout(page, width, fixture)
                fixture.expired = False
                page.goto(ORIGIN)
                fixture.changes.clear()
                check_models(page, fixture)
                assert not fixture.errors, fixture.errors
                print(width, "PASS binding cards, logout retry, account switch, model editing, discovery, creation, reset and session expiry")
            finally:
                context.close()
        browser.close()


if __name__ == "__main__":
    main()
