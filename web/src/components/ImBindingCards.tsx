import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import type { ImBindingsView, ImBindTokenView, ImFeishuQrView, ImQrBindView } from "../api/types";
import { relativeTime } from "../lib/relative-time";

const QR_STATUS_TEXT: Record<ImQrBindView["status"], string> = {
  pending: "等待扫码",
  scanned: "已扫码，请在手机确认",
  success: "绑定成功",
  expired: "二维码已过期，请重新生成",
  failed: "绑定失败，请重新生成",
};

const FEISHU_QR_STATUS_TEXT: Record<ImFeishuQrView["status"], string> = {
  pending: "正在创建飞书应用二维码…",
  qr_ready: "等待扫码",
  polling: "已扫码，请在飞书确认",
  success: "飞书应用已创建并绑定",
  expired: "二维码已过期，请重新生成",
  failed: "飞书扫码注册失败，请重新生成",
};

function Countdown({ expiresAt, active }: { expiresAt: string; active: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  const remaining = Date.parse(expiresAt) - now;
  if (!Number.isFinite(remaining)) return null;
  if (remaining <= 0) return <span>已过期</span>;
  const total = Math.floor(remaining / 1_000);
  const minutes = String(Math.floor(total / 60)).padStart(2, "0");
  const seconds = String(total % 60).padStart(2, "0");
  return (
    <span>
      剩余 {minutes}:{seconds}
    </span>
  );
}

function qrFailureText(error?: string, summary?: string): string {
  const known: Record<string, string> = {
    identity_already_bound: "该 IM 账号已绑定其他 Mira 账号，请先在原账号解绑。",
    missing_user_openid: "平台没有返回用户标识，请重新扫码。",
    missing_identity: "平台没有返回用户标识，请重新扫码。",
    channel_start_failed: "机器人通道启动失败，请重新扫码。",
    qr_failed: "平台未能完成扫码，请重新生成二维码。",
    invalid_credentials: "平台返回的凭证不完整，请重新扫码。",
    invalid_response: "扫码服务返回了无法识别的结果，请重试。",
    sidecar_unreachable: "扫码服务当前无法连接。",
    sidecar_rejected: "扫码服务拒绝了请求。",
    not_configured: "服务端未启用扫码绑定能力。",
    unreachable: "扫码服务当前无法连接。",
    upstream_rejected: "IM 平台拒绝了扫码请求。",
  };
  const base = known[error ?? ""] ?? "扫码绑定失败，请重新生成二维码。";
  return summary ? `${base}（平台返回：${summary}）` : base;
}

type QrPlatform = "qq" | "wechat";

interface BindingProps {
  imBindings: ImBindingsView;
  imBusy: boolean;
  unbindImPlatform: (platform: string) => Promise<void>;
}

interface QrProps extends BindingProps {
  platform: QrPlatform;
  title: string;
  qr?: ImQrBindView;
  startImQr: (platform: QrPlatform) => Promise<void>;
}

export function QrBindingCard({ platform, title, imBindings, qr, imBusy, startImQr, unbindImPlatform }: QrProps) {
  const binding = imBindings.platforms.find((item) => item.platform === platform) ?? null;
  const bound = binding?.status === "bound";
  const invalid = binding?.status === "invalid";
  const sidecarConfigured = imBindings.qr?.configured ?? imBindings.sidecar?.configured !== false;
  const transportLabel = (imBindings.transport ?? imBindings.qr?.transport) === "octop" ? "octop sidecar" : "Node 原生";
  const active = qr?.status === "pending" || qr?.status === "scanned";
  return (
    <div className="memory-card">
      <div className="memory-footer">
        <div>
          <strong>{title}</strong>
          <p className="muted small">
            使用你本人的 {title} 扫码，把该 IM 身份绑定到当前 Mira 账号。绑定后由你发起私聊才会得到回答；其他未绑定用户只会收到绑定引导。
          </p>
        </div>
        <span className={bound ? "binding-status is-bound" : "binding-status"}>
          {bound ? "已绑定" : !sidecarConfigured ? "未配置" : invalid ? "需重新扫码" : "未绑定"}
        </span>
      </div>

      {!sidecarConfigured ? (
        <p className="muted small">
          服务端尚未启用 {title} 扫码绑定（当前 transport：{transportLabel}）。请确认已安装原生依赖或配置
          <code> CLOUD_AGENT_IM_TRANSPORT</code>。
        </p>
      ) : null}

      {bound ? (
        <div className="memory-meta muted small">
          <span>绑定于 {binding?.boundAt ? relativeTime(binding.boundAt) : "未知"}</span>
          <span>最近活跃 {binding?.lastActiveAt ? relativeTime(binding.lastActiveAt) : "暂无"}</span>
          {binding?.externalUserIdMasked ? <span>IM 用户 {binding.externalUserIdMasked}</span> : null}
        </div>
      ) : null}

      {qr && !bound ? (
        <div className="im-token">
          <p className="muted small">
            {QR_STATUS_TEXT[qr.status]}
            {active ? (
              <>
                {" · "}
                <Countdown expiresAt={qr.expiresAt} active={active} />
              </>
            ) : null}
          </p>
          {qr.qrcodeImageUrl ? (
            <img className="im-qr" src={qr.qrcodeImageUrl} alt={`${title} 绑定二维码`} />
          ) : qr.qrcodeUrl && active ? (
            <div className="im-qr-wrap">
              <QRCodeSVG value={qr.qrcodeUrl} size={180} level="M" marginSize={2} title={`${title} 绑定二维码`} />
            </div>
          ) : null}
          {qr.status === "failed" ? (
            <p className="notice notice-transient small" role="alert">
              {qrFailureText(qr.error, qr.errorSummary)}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="memory-footer">
        {bound ? (
          <button
            type="button"
            className="danger small"
            onClick={() => void unbindImPlatform(platform)}
            disabled={imBusy}
          >
            解绑{title}
          </button>
        ) : (
          <button
            type="button"
            className="primary small"
            onClick={() => void startImQr(platform)}
            disabled={imBusy || !sidecarConfigured}
          >
            {imBusy ? "正在请求…" : qr ? "重新生成二维码" : "生成二维码"}
          </button>
        )}
        {invalid ? <span className="muted small">原凭据已失效，请重新扫码。</span> : null}
      </div>
    </div>
  );
}

interface FeishuProps extends BindingProps {
  imToken: ImBindTokenView | null;
  qr: ImFeishuQrView | null;
  generateImBindToken: () => Promise<void>;
  startFeishuQr: () => Promise<void>;
}

export function FeishuBindingCard({
  imBindings, imToken, qr, imBusy, generateImBindToken, startFeishuQr, unbindImPlatform,
}: FeishuProps) {
  const binding = imBindings.platforms.find((item) => item.platform === "feishu");
  const capability = imBindings.feishu;
  const bound = binding?.status === "bound";
  const invalid = binding?.status === "invalid";
  const configured = capability?.configured ?? false;
  const registrationAvailable = capability?.registrationAvailable ?? true;
  const active = qr?.status === "pending" || qr?.status === "qr_ready" || qr?.status === "polling";
  const requiredEnv = capability?.requiredEnv ?? ["FEISHU_APP_ID", "FEISHU_APP_SECRET"];
  return (
    <div className="memory-card">
      <div className="memory-footer">
        <div>
          <strong>飞书</strong>
          <p className="muted small">
            使用飞书 App 扫码创建并授权机器人应用，凭证由扫码直接产生；通道使用 WebSocket 长连接，不需要公网回调地址。绑定后由你发起私聊才会得到回答。
          </p>
        </div>
        <span className={bound ? "binding-status is-bound" : "binding-status"}>
          {bound ? "已绑定" : !registrationAvailable ? "未配置" : invalid ? "需重新扫码" : configured ? "已配置" : "未配置"}
        </span>
      </div>

      {!configured && !registrationAvailable ? (
        <p className="muted small">
          飞书应用未配置，且服务端未启用扫码注册。请设置
          {requiredEnv.map((name) => (
            <code key={name}> {name}</code>
          ))}
          后重启服务。
        </p>
      ) : null}
      {!configured && registrationAvailable ? (
        <p className="muted small">
          尚未配置飞书应用；扫码认证后将自动创建。也可预先设置
          {requiredEnv.map((name) => (
            <code key={name}> {name}</code>
          ))}
          。
        </p>
      ) : null}
      {configured && capability?.appIdMasked ? (
        <p className="muted small">当前应用：{capability.appIdMasked}（重新扫码可更新配置）</p>
      ) : null}

      {bound ? (
        <div className="memory-meta muted small">
          <span>绑定于 {binding?.boundAt ? relativeTime(binding.boundAt) : "未知"}</span>
          <span>最近活跃 {binding?.lastActiveAt ? relativeTime(binding.lastActiveAt) : "暂无"}</span>
          {binding?.externalUserIdMasked ? <span>飞书用户 {binding.externalUserIdMasked}</span> : null}
        </div>
      ) : null}

      {qr && !bound ? (
        <div className="im-token">
          <p className="muted small">
            {FEISHU_QR_STATUS_TEXT[qr.status]}
            {active && qr.qrcodeUrl ? (
              <>
                {" · "}
                <Countdown expiresAt={qr.expiresAt} active={active} />
              </>
            ) : null}
          </p>
          {qr.qrcodeUrl && active ? (
            <div className="im-qr-wrap">
              <QRCodeSVG value={qr.qrcodeUrl} size={180} level="M" marginSize={2} title="飞书绑定二维码" />
            </div>
          ) : null}
          {qr.status === "failed" || qr.status === "expired" ? (
            <p className="notice notice-transient small" role="alert">
              {qrFailureText(qr.error, undefined)}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="memory-footer">
        {bound ? (
          <button
            type="button"
            className="danger small"
            onClick={() => void unbindImPlatform("feishu")}
            disabled={imBusy}
          >
            解绑飞书
          </button>
        ) : (
          <button
            type="button"
            className="primary small"
            onClick={() => void startFeishuQr()}
            disabled={imBusy || !registrationAvailable}
          >
            {imBusy ? "正在生成…" : qr && active ? "重新生成二维码" : "生成飞书二维码"}
          </button>
        )}
        {invalid ? <span className="muted small">原凭据已失效，请重新扫码。</span> : null}
      </div>

      {!bound ? (
        <details className="im-fallback">
          <summary>扫码失败？使用绑定码兜底</summary>
          <div className="memory-footer">
            <button
              type="button"
              className="secondary small"
              onClick={() => void generateImBindToken()}
              disabled={imBusy}
            >
              {imToken ? "重新生成绑定码" : "生成绑定码"}
            </button>
          </div>
          {imToken ? (
            <div className="im-token">
              <p className="muted small">绑定码（{relativeTime(imToken.expiresAt)} 过期）</p>
              <code className="im-code">{imToken.command}</code>
              <ol className="im-steps">
                {imToken.instructions.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ol>
              {imToken.appLink ? (
                <a className="primary small button" href={imToken.appLink} target="_blank" rel="noreferrer">
                  打开飞书机器人
                </a>
              ) : null}
            </div>
          ) : null}
        </details>
      ) : null}
    </div>
  );
}
