/**
 * Minimal same-origin web login surface (AGT-118).
 *
 * The page is served by the loopback management API and exposed at `/` by the
 * owner gateway. It never receives the `mas_v1` application token: the session
 * cookie is HttpOnly and the only readable cookie is the double-submit CSRF
 * token. All login/session work happens through the existing `/oauth/*` routes.
 */

import { WEB_CONTENT_SECURITY_POLICY } from "./owner-gateway.mjs";

export const WEB_LOGIN_PATH = "/";

export const WEB_PATHS = Object.freeze(new Set([WEB_LOGIN_PATH]));

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>烤派</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    background: #0f1419; color: #e8eef5; }
  main { width: min(92vw, 420px); padding: 2rem; border-radius: 16px;
    background: #1a2129; border: 1px solid #2c3844; }
  h1 { margin: 0 0 .35rem; font-size: 1.35rem; }
  .sub { margin: 0 0 1.5rem; color: #9fb0c0; font-size: .9rem; }
  .state { margin: 0 0 1.25rem; font-size: .95rem; line-height: 1.5; }
  .muted { color: #9fb0c0; }
  .error { color: #ff9b9b; }
  .subject { font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    background: #0f1419; border: 1px solid #2c3844; border-radius: 8px;
    padding: .35rem .5rem; word-break: break-all; }
  .actions { display: flex; gap: .6rem; flex-wrap: wrap; }
  button, a.button { appearance: none; border: 0; border-radius: 10px;
    padding: .65rem 1rem; font-size: .95rem; font-weight: 600; cursor: pointer;
    text-decoration: none; display: inline-block; }
  .primary { background: #2f81f7; color: #fff; }
  .danger { background: #c93c3c; color: #fff; }
  .secondary { background: #2c3844; color: #e8eef5; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <h1>烤派</h1>
  <p class="sub">由 Mira 支持的云端智能体</p>

  <p class="state" id="state-text">正在检查登录状态…</p>
  <p class="state muted" id="detail-text" hidden></p>

  <div class="actions">
    <button class="primary" id="login" hidden>使用 Mira ID 登录</button>
    <button class="secondary" id="retry" hidden>重新检查</button>
    <button class="secondary" id="logout" hidden>退出登录</button>
    <button class="danger" id="logout-confirm" hidden>确认退出</button>
    <button class="secondary" id="logout-cancel" hidden>取消</button>
  </div>
</main>
<script>
(function () {
  "use strict";
  var LOGGED_IN_FLAG = "cloud_pi_was_logged_in";
  var ERROR_TEXT = {
    authorization_denied: "Mira ID 授权被拒绝或已取消，请重新登录。",
    invalid_request: "登录请求无效或已过期，请重新登录。",
    invalid_token: "Mira ID 返回的凭据无效，请重新登录。",
    oauth_exchange_failed: "与 Mira ID 交换凭据失败，请稍后重试。",
    oauth_unavailable: "Mira ID 暂时不可用，请稍后重试。",
    login_failed: "登录失败，请重新登录。"
  };
  var els = {
    text: document.getElementById("state-text"),
    detail: document.getElementById("detail-text"),
    login: document.getElementById("login"),
    retry: document.getElementById("retry"),
    logout: document.getElementById("logout"),
    confirm: document.getElementById("logout-confirm"),
    cancel: document.getElementById("logout-cancel")
  };
  var pollTimer = null;

  function csrfToken() {
    var parts = String(document.cookie || "").split(";");
    for (var i = 0; i < parts.length; i += 1) {
      var part = parts[i].trim();
      if (part.indexOf("cloud_pi_csrf=") === 0) {
        return decodeURIComponent(part.slice("cloud_pi_csrf=".length));
      }
    }
    return "";
  }

  function hideActions() {
    els.login.hidden = true;
    els.retry.hidden = true;
    els.logout.hidden = true;
    els.confirm.hidden = true;
    els.cancel.hidden = true;
  }

  function render(kind, extra) {
    hideActions();
    els.detail.hidden = true;
    els.detail.textContent = "";
    if (kind === "loading") {
      els.text.textContent = "正在检查登录状态…";
      return;
    }
    if (kind === "authorizing") {
      els.text.textContent = "正在跳转到 Mira ID 授权…";
      return;
    }
    if (kind === "logged_out") {
      els.text.textContent = "尚未登录烤派。";
      els.login.hidden = false;
      return;
    }
    if (kind === "expired") {
      els.text.textContent = "登录会话已过期，请重新登录。";
      els.login.hidden = false;
      return;
    }
    if (kind === "auth_failed") {
      els.text.textContent = ERROR_TEXT[extra] || ERROR_TEXT.login_failed;
      els.detail.textContent = "错误码：" + extra;
      els.detail.hidden = false;
      els.login.hidden = false;
      return;
    }
    if (kind === "logout_pending") {
      els.text.textContent = "正在退出烤派…";
      return;
    }
    if (kind === "logout_failed") {
      els.text.textContent = "尚未确认退出。请检查网络并重试。";
      els.confirm.hidden = false;
      return;
    }
    if (kind === "local_logout") {
      els.text.textContent = "已退出烤派，尚未确认 Mira ID 已撤销本次应用授权。";
      els.login.hidden = false;
      return;
    }
    if (kind === "unavailable") {
      els.text.textContent = "暂时无法连接烤派服务，请稍后重试。";
      els.retry.hidden = false;
      return;
    }
    if (kind === "logged_in") {
      els.text.textContent = "已登录。";
      els.detail.textContent = "账号：" + (extra && extra.subject ? extra.subject : "（未知）");
      els.detail.hidden = false;
      els.logout.hidden = false;
      return;
    }
    if (kind === "confirm_logout") {
      els.text.textContent = "确认退出当前 Mira ID 会话？";
      els.confirm.hidden = false;
      els.cancel.hidden = false;
    }
  }

  function stopPolling() {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    // Keep the sliding window alive while the page is open. The absolute cap
    // remains the Mira ID application-session expiry.
    pollTimer = window.setInterval(function () { checkSession(true); }, 5 * 60 * 1000);
  }

  function checkSession(silent) {
    if (!silent) render("loading");
    return fetch("/oauth/session", {
      credentials: "same-origin",
      headers: { accept: "application/json" }
    }).then(function (response) {
      if (response.status === 200) {
        return response.json().then(function (data) {
          window.sessionStorage.setItem(LOGGED_IN_FLAG, "1");
          render("logged_in", data);
          startPolling();
        });
      }
      if (response.status === 401) {
        var wasLoggedIn = window.sessionStorage.getItem(LOGGED_IN_FLAG) === "1";
        window.sessionStorage.removeItem(LOGGED_IN_FLAG);
        stopPolling();
        render(wasLoggedIn ? "expired" : "logged_out");
        return;
      }
      stopPolling();
      render("unavailable");
    }).catch(function () {
      stopPolling();
      render("unavailable");
    });
  }

  function logout() {
    stopPolling();
    render("logout_pending");
    fetch("/oauth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { "x-csrf-token": csrfToken(), accept: "application/json" }
    }).then(async function (response) {
      if (response.status === 204) render("logged_out");
      else if (response.status === 200 && (await response.json()).remoteRevoked === false) render("local_logout");
      else return render("logout_failed");
      window.sessionStorage.removeItem(LOGGED_IN_FLAG);
    }).catch(function () {
      render("logout_failed");
    });
  }

  els.login.addEventListener("click", function () {
    render("authorizing");
    window.setTimeout(function () { window.location.assign("/oauth/start"); }, 60);
  });
  els.retry.addEventListener("click", function () { checkSession(false); });
  els.logout.addEventListener("click", function () { stopPolling(); render("confirm_logout"); });
  els.confirm.addEventListener("click", logout);
  els.cancel.addEventListener("click", function () {
    checkSession(true);
  });
  window.addEventListener("pagehide", stopPolling);

  var params = new URLSearchParams(window.location.search);
  var loginError = params.get("login_error");
  if (loginError) {
    window.history.replaceState(null, "", "/");
    render("auth_failed", loginError);
    return;
  }
  checkSession(false);
})();
</script>
</body>
</html>
`;

export function createWebUiService() {
  function handleHttp({ method, pathname } = {}) {
    if (!WEB_PATHS.has(pathname)) return { status: 404, body: { error: "not_found" } };
    if (String(method ?? "").toUpperCase() !== "GET") {
      return { status: 405, body: { error: "method_not_allowed" }, headers: { allow: "GET" } };
    }
    return {
      status: 200,
      rawBody: HTML,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": WEB_CONTENT_SECURITY_POLICY,
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
      },
    };
  }

  return { handleHttp, path: WEB_LOGIN_PATH };
}
