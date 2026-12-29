import { useEffect, useRef, useState, type ComponentType } from "react";
import { createApiClient, HttpError, type ApiClient } from "../api/client";
import { BrandLogo } from "./Navigation";
import { IconChevronRight, IconLogout } from "./Icons";
import { WebClipButton } from "./WebClip";

export interface WorkspaceProps {
  api: ApiClient;
  subject: string;
  onExpired: () => void;
  onLogout: () => void;
}

type State =
  | { phase: "checking" | "offline" | "authorizing" | "exiting" | "retry" }
  | { phase: "anonymous"; notice?: string }
  | { phase: "ready"; subject: string };

// Share only an unfinished action across tabs, never an identity or credential.
const PENDING = "cloud-pi.logout-pending";
const LOGIN_ERRORS = new Map([
  ["authorization_denied", "你已取消 Mira ID 授权。"],
  ["invalid_request", "登录链接已失效，请重新登录。"],
  ["invalid_token", "登录凭据无效，请重新登录。"],
  ["oauth_exchange_failed", "未能完成授权，请重新登录。"],
  ["oauth_unavailable", "暂时无法连接 Mira ID，请稍后重试。"],
]);

function pendingLogout(action: "read" | "set" | "clear"): boolean {
  try {
    if (action === "set") localStorage.setItem(PENDING, "1");
    if (action === "clear") localStorage.removeItem(PENDING);
    return localStorage.getItem(PENDING) === "1";
  } catch {
    // Browser storage policy must never prevent a server-side logout.
    return false;
  }
}

function initialState(): State {
  if (pendingLogout("read")) return { phase: "retry" };
  const reason = new URLSearchParams(location.search).get("login_error");
  if (reason) return { phase: "anonymous", notice: LOGIN_ERRORS.get(reason) ?? "登录未完成，请重试。" };
  return { phase: "checking" };
}

export function SessionGate({ Workspace }: { Workspace: ComponentType<WorkspaceProps> }) {
  const [api] = useState(() => createApiClient());
  const [state, setState] = useState<State>(initialState);

  useEffect(() => {
    const url = new URL(location.href);
    if (url.searchParams.has("login_error")) {
      url.searchParams.delete("login_error");
      history.replaceState(null, "", url);
    }
    function onStorage(event: StorageEvent) {
      if (event.key === PENDING) setState(event.newValue ? { phase: "retry" } : { phase: "anonymous" });
    }
    function onShow(event: PageTransitionEvent) {
      if (event.persisted) setState(initialState());
    }
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", onShow);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pageshow", onShow);
    };
  }, []);

  useEffect(() => {
    if (state.phase !== "checking") return;
    let active = true;
    api.getSession().then(
      ({ subject }) => {
        if (active) setState({ phase: "ready", subject });
      },
      (error) => {
        if (active) setState({ phase: error instanceof HttpError && error.needsLogin ? "anonymous" : "offline" });
      },
    );
    return () => { active = false; };
  }, [state.phase, api]);

  async function logout() {
    setState({ phase: "exiting" });
    pendingLogout("set");
    try {
      const { remoteRevoked } = await api.logout();
      pendingLogout("clear");
      setState({
        phase: "anonymous",
        notice: remoteRevoked ? undefined : "已退出烤派，尚未确认 Mira ID 已撤销本次应用授权。",
      });
    } catch {
      setState({ phase: "retry" });
    }
  }

  if (state.phase === "ready") {
    // Unmounting drops requests, previews and drafts before another account opens.
    return <Workspace
      key={state.subject}
      api={api}
      subject={state.subject}
      onExpired={() => setState({ phase: "anonymous", notice: "登录已过期，请重新登录。" })}
      onLogout={logout}
    />;
  }

  return (
    <div className="auth-shell">
      <div className="auth-topbar"><WebClipButton /></div>
      <main className="auth-main">
        <div className="auth-card card">
          <h1><BrandLogo /></h1>
          {state.phase === "checking" && <p role="status">正在检查登录状态…</p>}
          {state.phase === "exiting" && <p role="status">正在退出烤派…</p>}
          {state.phase === "authorizing" && <p role="status">正在前往 Mira ID 授权…</p>}
          {state.phase === "offline" && <>
            <p role="alert">暂时无法连接烤派服务。</p>
            <button type="button" className="secondary" onClick={() => setState({ phase: "checking" })}>重新连接</button>
          </>}
          {state.phase === "retry" && <>
            <p role="alert">尚未确认退出。请检查网络并重试，成功退出前请勿将设备交给他人。</p>
            <button type="button" className="primary" onClick={logout}>重试退出</button>
          </>}
          {state.phase === "anonymous" && <>
            {state.notice ? <p role="alert">{state.notice}</p> : <p>使用 Mira ID 登录后即可开始对话。</p>}
            <a className="primary button" href="/oauth/start"
              onClick={(event) => {
                if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) setState({ phase: "authorizing" });
              }}>使用 Mira ID 登录</a>
          </>}
        </div>
      </main>
    </div>
  );
}

export function LogoutButton({ onConfirm }: { onConfirm: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button type="button" className="me-row danger-row" onClick={() => dialog.current?.showModal()}>
      <span className="me-row-icon" aria-hidden="true"><IconLogout /></span>
      <span className="me-row-body"><span>退出登录</span><span className="me-row-sub">退出本浏览器中的烤派账号</span></span>
      <span className="me-row-chevron" aria-hidden="true"><IconChevronRight /></span>
    </button>
    <dialog className="logout-dialog" ref={dialog} aria-labelledby="logout-title">
      <h2 id="logout-title">退出烤派？</h2>
      <p>此浏览器中的烤派页面会一起退出，未发送的草稿会被清除。</p>
      <form method="dialog">
        <button type="submit" className="secondary">取消</button>
        <button type="button" className="danger" onClick={onConfirm}>确认退出</button>
      </form>
    </dialog>
  </>;
}
