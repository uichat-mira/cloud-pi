import type { ErrorInfo } from "../lib/errors";

export function ErrorNotice({ info, onRetry }: { info: ErrorInfo; onRetry?: () => void }) {
  return (
    <div className={`notice notice-${info.kind}`} role="alert">
      <strong>{info.title}</strong>
      <span>{info.detail}</span>
      {info.action ? <span>{info.action}</span> : null}
      {onRetry && info.retryable ? (
        <button type="button" className="link-button" onClick={onRetry}>
          重试
        </button>
      ) : null}
    </div>
  );
}
