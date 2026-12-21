export type ErrorKind =
  | "auth"
  | "conflict"
  | "rate_limited"
  | "budget"
  | "not_found"
  | "invalid"
  | "transient"
  | "cancelled"
  | "unknown";

export interface ErrorInfo {
  code: string;
  kind: ErrorKind;
  title: string;
  detail: string;
  action: string | null;
  retryable: boolean;
}

export interface ErrorOptions {
  retryAfterMs?: number;
  fallbackCode?: string;
}

function retryAction(retryAfterMs: number | undefined, suffix = "后重试。"): string {
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    const seconds = Math.max(1, Math.ceil(retryAfterMs / 1_000));
    return `请在 ${seconds} 秒${suffix}`;
  }
  return `请稍${suffix}`;
}

function info(
  code: string,
  kind: ErrorKind,
  title: string,
  detail: string,
  action: string | null,
  retryable: boolean,
): ErrorInfo {
  return { code, kind, title, detail, action, retryable };
}

/** Map a terminal SSE `error.code` to actionable UI copy. */
export function describeSseError(code: string, options: ErrorOptions = {}): ErrorInfo {
  switch (code) {
    case "UNAUTHENTICATED":
      return info(code, "auth", "登录已失效", "需要重新登录 Mira ID 才能继续。", "请重新登录后再试。", false);
    case "FORBIDDEN":
      return info(code, "auth", "没有访问权限", "当前账号无权查看或操作这段对话。", "请刷新页面或切换账号。", false);
    case "NOT_FOUND":
      return info(code, "not_found", "内容已不存在", "该会话或回答可能已被删除。", "请刷新会话列表。", false);
    case "INVALID_REQUEST":
      return info(code, "invalid", "请求无效", "发送内容或参数未通过服务端校验。", "请检查内容后重试。", false);
    case "CONFLICT":
      return info(
        code,
        "conflict",
        "当前会话仍在生成",
        "同一会话同时只能有一个回答在生成。",
        "先取消当前回答或等待完成后再发送。",
        false,
      );
    case "RATE_LIMITED":
      return info(
        code,
        "rate_limited",
        "请求过于频繁",
        "并发或请求速率已达上限。",
        retryAction(options.retryAfterMs),
        true,
      );
    case "BUDGET_EXCEEDED":
      return info(
        code,
        "budget",
        "额度已用完",
        "今天的可用额度不足，无法继续生成。",
        "请明天再试，或联系管理员调整额度。",
        false,
      );
    case "TIMEOUT":
      return info(code, "transient", "回答超时", "模型在限定时间内没有完成回答。", "可以重试这次提问。", true);
    case "TOOL_BUDGET_EXHAUSTED":
      return info(
        code,
        "invalid",
        "工具调用次数已达上限",
        "本次回答需要的工具调用次数超过了上限，未能完成全部步骤。",
        "请简化请求后重试。",
        false,
      );
    case "UPSTREAM_FAILED":
      return info(code, "transient", "模型服务暂时不可用", "上游生成服务出错，本次回答已终止。", "请稍后重试。", true);
    case "CANCELLED":
      return info(code, "cancelled", "已取消", "本次回答已停止，已生成的内容会保留。", null, false);
    case "EVENTS_EXPIRED":
      return info(
        code,
        "transient",
        "事件流已过期",
        "逐帧事件已超过保留时间，正在改读服务端最终回答。",
        null,
        false,
      );
    default:
      return info(
        options.fallbackCode ?? code,
        "unknown",
        "回答失败",
        "生成过程中出现未知错误。",
        "请重试；若持续失败请刷新页面。",
        true,
      );
  }
}

/** Map an HTTP status (and optional API error code) to actionable UI copy. */
export function describeHttpError(
  status: number,
  code?: string | null,
  options: ErrorOptions = {},
): ErrorInfo {
  switch (status) {
    case 401:
      return info(
        code ?? "unauthenticated",
        "auth",
        "需要登录",
        "登录状态缺失或已过期。",
        "请使用 Mira ID 重新登录。",
        false,
      );
    case 403: {
      // The owner gateway rejects browser writes for origin/CSRF reasons, while
      // the agent rejects model administration for a non-maintainer account.
      // Both arrive as 403, so the copy must follow the error code.
      const denied = code === "forbidden" || code === "FORBIDDEN";
      return info(
        code ?? "forbidden",
        "auth",
        denied ? "没有操作权限" : "写操作被拒绝",
        denied
          ? "当前 Mira 账号不是这个云 Pi 实例的维护者，不能进行模型管理。"
          : "登录信息、来源或 CSRF 校验未通过。",
        denied
          ? "如需授权，请让维护者把 CLOUD_AGENT_OWNER_ACCOUNT_ID 设为你的账号后重启服务。"
          : "请刷新页面后重试；仍失败请重新登录。",
        false,
      );
    }
    case 404:
      return info(
        code ?? "not_found",
        "not_found",
        "内容已不存在",
        "会话或消息可能已被删除。",
        "请刷新会话列表。",
        false,
      );
    case 409:
      return info(
        code ?? "conflict",
        "conflict",
        "当前会话仍在生成",
        "同一会话同时只能有一个回答在生成。",
        "先取消当前回答或等待完成后再发送。",
        false,
      );
    case 429:
      return info(
        code ?? "rate_limited",
        "rate_limited",
        "请求过于频繁",
        "并发或请求速率已达上限。",
        retryAction(options.retryAfterMs),
        true,
      );
    case 402:
      return info(
        code ?? "budget_exceeded",
        "budget",
        "额度已用完",
        "今天的可用额度不足，无法继续生成。",
        "请明天再试，或联系管理员调整额度。",
        false,
      );
    case 400:
    case 413:
    case 415:
      return info(
        code ?? "invalid_request",
        "invalid",
        "请求无效",
        "发送内容或参数未通过服务端校验。",
        "请检查内容后重试。",
        false,
      );
    case 422:
      return info(
        code ?? "unprocessable_entity",
        "invalid",
        "当前模型不支持图片",
        "所选模型不支持图片输入，图片无法送入模型。",
        "请切换到支持视觉的模型后再发送图片。",
        false,
      );
    case 503:
      return info(
        code ?? "busy",
        "transient",
        "服务暂时不可用",
        "Cloud Pi 尚未准备好处理该请求。",
        "请稍后重试。",
        true,
      );
    default:
      if (status >= 500) {
        return info(
          code ?? "internal_error",
          "transient",
          "服务端错误",
          "服务器暂时无法完成请求。",
          "请稍后重试。",
          true,
        );
      }
      return info(
        code ?? `http_${status}`,
        "unknown",
        "请求失败",
        "服务端返回了未预期的结果。",
        "请重试；若持续失败请刷新页面。",
        true,
      );
  }
}

export function describeNetworkError(): ErrorInfo {
  return info(
    "network_error",
    "transient",
    "网络连接中断",
    "与 Cloud Pi 的连接不可用。",
    "将自动重连；也可以稍后手动重试。",
    true,
  );
}

export interface ImBindingErrorOptions {
  hint?: string;
  summary?: string;
}

function withSummary(detail: string, options: ImBindingErrorOptions): string {
  return options.summary && !detail.includes(options.summary) ? `${detail}（平台返回：${options.summary}）` : detail;
}

/**
 * Map an IM binding error code to copy that distinguishes "not configured"
 * from "configured but unreachable" and from an upstream platform rejection.
 * The Web page must never collapse these into a generic "服务暂时不可用".
 */
export function describeImBindingError(code: string, options: ImBindingErrorOptions = {}): ErrorInfo {
  switch (code) {
    case "sidecar_not_configured":
      return info(
        code,
        "invalid",
        "扫码服务未配置",
        options.hint ?? "服务端尚未配置 octop-gateway sidecar，QQ 与微信无法生成二维码。",
        "需要部署 deploy/octop-gateway 并配置 CLOUD_AGENT_OCTOP_URL / CLOUD_AGENT_OCTOP_SECRET。",
        false,
      );
    case "sidecar_unreachable":
      return info(
        code,
        "transient",
        "扫码服务无法连接",
        withSummary(options.hint ?? "octop-gateway 已配置，但当前无法连接。", options),
        "请确认 sidecar 正在运行后重试。",
        true,
      );
    case "sidecar_rejected":
      return info(
        code,
        "transient",
        "扫码服务拒绝了请求",
        withSummary(options.hint ?? "octop-gateway 拒绝了本次请求。", options),
        "请检查 sidecar 与本服务的共享密钥是否一致，然后重试。",
        true,
      );
    case "invalid_credentials":
      return info(
        code,
        "invalid",
        "扫码结果缺少凭证",
        withSummary(options.hint ?? "平台没有返回可用的机器人凭证。", options),
        "请重新扫码。",
        false,
      );
    case "qr_failed":
    case "sidecar_error":
    case "invalid_response":
      return info(
        code,
        "transient",
        "扫码流程未完成",
        withSummary(options.hint ?? "sidecar 未能完成本次扫码请求。", options),
        "请重新生成二维码后再试。",
        true,
      );
    case "feishu_registration_unavailable":
      return info(
        code,
        "invalid",
        "飞书扫码注册不可用",
        options.hint ?? "服务端未启用飞书扫码注册能力。",
        "请让管理员检查服务端版本与飞书 SDK 配置。",
        false,
      );
    case "registration_in_progress":
      return info(
        code,
        "conflict",
        "已有飞书扫码进行中",
        options.hint ?? "同一账号同时只允许一个飞书扫码注册。",
        "请完成当前扫码，或等待其过期后重新生成。",
        false,
      );
    case "invalid_app_id":
      return info(
        code,
        "invalid",
        "飞书应用 ID 无效",
        options.hint ?? "appId 必须以 cli_ 开头。",
        "请清除后重新扫码创建应用。",
        false,
      );
    case "identity_already_bound":
      return info(
        code,
        "conflict",
        "该 IM 账号已绑定其他 Mira 账号",
        options.hint ?? "同一个 IM 身份不能被两个 Mira 账号同时占用。",
        "请先在原账号解绑后再试。",
        false,
      );
    case "missing_identity":
    case "missing_user_openid":
      return info(
        code,
        "invalid",
        "平台未返回用户标识",
        options.hint ?? "扫码结果缺少可路由的用户身份。",
        "请重新扫码；若持续失败请检查应用权限。",
        true,
      );
    case "channel_start_failed":
      return info(
        code,
        "transient",
        "机器人通道启动失败",
        options.hint ?? "平台凭证已获取，但机器人长连接启动失败。",
        "请重新扫码或稍后重试。",
        true,
      );
    default:
      return info(
        code,
        "unknown",
        "IM 绑定失败",
        withSummary("绑定请求未能完成。", options),
        "请刷新后重试。",
        true,
      );
  }
}

/** Memory deletion uses 404 to hide existence, so its copy must not imply retry. */
export function describeMemoryDeleteFailure(status: number, code?: string | null): ErrorInfo {
  if (status === 404) {
    return info(
      code ?? "not_found",
      "not_found",
      "记忆不存在",
      "这条记忆可能已经被删除，或其他账号无权查看。",
      "请刷新记忆列表。",
      false,
    );
  }
  return describeHttpError(status, code);
}
