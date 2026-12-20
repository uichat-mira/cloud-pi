import type { ReactNode } from "react";
import { IconChat, IconChevronRight, IconLink, IconMemory, IconTasks } from "./Icons";

export function BrandLogo() {
  return <img className="brand-logo" src="/brand/cloud-pi-zh.svg" alt="烤派" />;
}

export function SidebarToggle({ expanded, onClick }: { expanded: boolean; onClick: () => void }) {
  const title = expanded ? "收起侧栏" : "展开侧栏";
  return (
    <button
      type="button"
      className="rail-toggle"
      onClick={onClick}
      aria-label={title}
      title={title}
      aria-expanded={expanded}
    >
      <svg
        width="19"
        height="19"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M9 4V20" />
      </svg>
    </button>
  );
}

interface NavigationProps {
  view: string;
  subject: string;
  busy: boolean;
  children: ReactNode;
  onCollapse: () => void;
  onChat: () => void;
  onNew: () => void;
  onMemory: () => void;
  onTasks: () => void;
  onIm: () => void;
  onAccount: () => void;
}

export function Navigation(props: NavigationProps) {
  const { view, subject } = props;
  return (
    <nav className="rail" aria-label="主导航">
      <div className="rail-head">
        <button type="button" className="logo" onClick={props.onChat} title="返回对话">
          <BrandLogo />
        </button>
        <SidebarToggle expanded onClick={props.onCollapse} />
      </div>
      <button type="button" className="start" disabled={props.busy} onClick={props.onNew}>
        <IconChat />
        新建会话
      </button>
      <button type="button" aria-current={view === "memory" ? "page" : undefined} onClick={props.onMemory}>
        <IconMemory />
        记忆
      </button>
      <button type="button" aria-current={view === "schedules" ? "page" : undefined} onClick={props.onTasks}>
        <IconTasks />
        定时任务
      </button>
      <button type="button" aria-current={view === "im" ? "page" : undefined} onClick={props.onIm}>
        <IconLink />
        消息绑定
      </button>
      {props.children}
      <button
        type="button"
        className="account"
        aria-current={view === "me" ? "page" : undefined}
        onClick={props.onAccount}
        title="我的"
      >
        <span className="initial" aria-hidden="true">
          {Array.from(subject)[0]?.toUpperCase() || "烤"}
        </span>
        <span className="account-name">{subject || "我的"}</span>
        <IconChevronRight />
      </button>
    </nav>
  );
}
