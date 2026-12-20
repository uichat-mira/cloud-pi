import { IconArrowUp, IconChat, IconMemory, IconTasks } from "./Icons";

const shortcuts = [
  { label: "整理今天的消息", Icon: IconChat },
  { label: "设一个提醒", Icon: IconTasks },
  { label: "回顾偏好", Icon: IconMemory },
];

function greetingForNow(): string {
  const hour = new Date().getHours();
  if (hour < 12) return "早上好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

interface WelcomeProps {
  subject: string;
  draft: string;
  modelName: string;
  busy: boolean;
  onDraft: (value: string) => void;
  onStart: (prefill?: string) => void;
  onModels: () => void;
}

export function Welcome({ subject, draft, modelName, busy, onDraft, onStart, onModels }: WelcomeProps) {
  // Mira ID subjects can be opaque identifiers. Keep those in the account view.
  const displayName = /^[\p{L}][\p{L}\d ._-]{0,17}$/u.test(subject) ? subject : "";
  return (
    <section className="welcome" aria-label="新对话">
      <img className="hills" src="/brand/hills.svg" width="440" height="132" alt="" />
      <h1>
        {greetingForNow()}
        {displayName && (
          <>
            ，<span>{displayName}</span>
          </>
        )}
      </h1>
      <form
        className="prompt"
        onSubmit={(event) => {
          event.preventDefault();
          onStart();
        }}
      >
        <textarea
          aria-label="新会话草稿"
          placeholder="想让我帮你做点什么？"
          rows={2}
          value={draft}
          maxLength={32_768}
          onChange={(event) => onDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (!busy) onStart();
            }
          }}
        />
        <div className="prompt-actions">
          <button
            type="button"
            title="进入会话添加附件"
            aria-label="进入会话添加附件"
            disabled={busy}
            onClick={() => onStart()}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="M20 11L11 20A6 6 0 0 1 2.5 11.5L12 2A4 4 0 0 1 18 8L8.5 17.5A2 2 0 0 1 5.5 14.5L14 6" />
            </svg>
          </button>
          <button
            type="button"
            className="prompt-model"
            title="管理模型"
            aria-haspopup="dialog"
            onClick={onModels}
          >
            <span>{modelName || "模型管理"}</span>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="M3 6L8 11L13 6" />
            </svg>
          </button>
          <button className="go" type="submit" disabled={busy} aria-label="新建会话" title="新建会话">
            <IconArrowUp />
          </button>
        </div>
      </form>
      <div className="shortcuts" aria-label="快捷开始">
        {shortcuts.map(({ label, Icon }) => (
          <button key={label} type="button" disabled={busy} onClick={() => onStart(label)}>
            <Icon />
            {label}
          </button>
        ))}
      </div>
    </section>
  );
}
