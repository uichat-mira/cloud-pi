/**
 * Outbound discovery of upstream OpenAI-compatible models (AGT-145).
 *
 * Callers pass already-validated connection settings from the registry. This
 * module never logs or includes the API key in errors or results; the only
 * outbound request is `GET {baseUrl}/models` with bounded time and size.
 */
export const MODEL_DISCOVERY_LIMITS = Object.freeze({
  timeoutMs: 10_000,
  maxResponseBytes: 2 * 1024 * 1024,
  maxModels: 500,
});

export const MODEL_DISCOVERY_ERROR = Object.freeze({
  INVALID_REQUEST: "invalid_request",
  UPSTREAM_UNAVAILABLE: "upstream_unavailable",
});

export class ModelDiscoveryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ModelDiscoveryError";
    this.code = code;
  }
}

function invalid(message) {
  return new ModelDiscoveryError(MODEL_DISCOVERY_ERROR.INVALID_REQUEST, message);
}

function unavailable(message) {
  return new ModelDiscoveryError(MODEL_DISCOVERY_ERROR.UPSTREAM_UNAVAILABLE, message);
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readBoundedText(response, maxBytes) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw unavailable("上游模型列表响应过大，无法解析（response too large）。");
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw unavailable("上游模型列表响应过大，无法解析（response too large）。");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > maxBytes) {
        tooLarge = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }
  if (tooLarge) {
    throw unavailable("上游模型列表响应过大，无法解析（response too large）。");
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseModelList(payload) {
  let items;
  if (isObject(payload) && Array.isArray(payload.data)) items = payload.data;
  else if (isObject(payload) && Array.isArray(payload.models)) items = payload.models;
  else {
    throw invalid("上游响应缺少模型数组（data 或 models），无法解析模型列表。");
  }

  const seen = new Map();
  for (const item of items) {
    if (!isObject(item)) throw invalid("上游模型列表条目格式无法解析。");
    let rawId;
    if (item.id !== undefined) {
      if (typeof item.id !== "string") throw invalid("上游模型列表条目 id 字段无法解析。");
      rawId = item.id;
    } else if (item.name !== undefined) {
      if (typeof item.name !== "string") throw invalid("上游模型列表条目 name 字段无法解析。");
      rawId = item.name;
    } else {
      throw invalid("上游模型列表条目缺少 id 或 name 字段。");
    }
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    const rawOwner =
      typeof item.owned_by === "string"
        ? item.owned_by
        : typeof item.ownedBy === "string"
          ? item.ownedBy
          : "";
    const ownedBy = rawOwner.trim() || null;
    seen.set(id, { id, ownedBy });
  }

  const sorted = [...seen.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const truncated = sorted.length > MODEL_DISCOVERY_LIMITS.maxModels;
  const models = sorted.slice(0, MODEL_DISCOVERY_LIMITS.maxModels);
  return { models, count: models.length, truncated };
}

export async function discoverUpstreamModels({ baseUrl, apiKey, fetchImpl = fetch, timeoutMs } = {}) {
  if (typeof baseUrl !== "string" || !baseUrl) throw invalid("Base URL 无效，无法发现模型。");
  if (typeof apiKey !== "string" || !apiKey || /[\r\n\0]/.test(apiKey)) {
    throw invalid("API 密钥格式不合法，无法发现模型。");
  }
  let target;
  try {
    // baseUrl has already passed the registry parseBaseUrl rule; re-check the
    // derived target so a direct caller cannot introduce credentials or query.
    target = new URL(`${baseUrl.replace(/\/+$/, "")}/models`);
  } catch {
    throw invalid("Base URL 无效，无法发现模型。");
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw invalid("Base URL 仅支持 http/https。");
  }
  if (target.username || target.password || target.search || target.hash) {
    throw invalid("Base URL 不允许包含凭据、查询参数或片段。");
  }

  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : MODEL_DISCOVERY_LIMITS.timeoutMs;
  let response;
  try {
    response = await fetchImpl(target.toString(), {
      method: "GET",
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(effectiveTimeout),
    });
  } catch (error) {
    const name = error?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw unavailable("连接上游模型列表服务超时，请稍后重试（unable to reach upstream）。");
    }
    throw unavailable("无法连接上游模型列表服务，请检查 Base URL 与网络（unable to reach upstream）。");
  }

  if (response.status === 401 || response.status === 403) {
    throw invalid(`上游拒绝了该 API 密钥（API key rejected, HTTP ${response.status}）。`);
  }
  if (response.status === 404) {
    throw invalid("上游未提供 /models 接口（HTTP 404），可手动填写模型名称。");
  }
  if (!response.ok) {
    if (response.status >= 500 || response.status === 429) {
      throw unavailable(`上游模型列表服务响应异常（HTTP ${response.status}），请稍后重试。`);
    }
    throw invalid(`上游拒绝了模型列表请求（HTTP ${response.status}）。`);
  }

  let text;
  try {
    text = await readBoundedText(response, MODEL_DISCOVERY_LIMITS.maxResponseBytes);
  } catch (error) {
    if (error instanceof ModelDiscoveryError) throw error;
    throw unavailable("读取上游模型列表响应失败（response error）。");
  }

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw invalid("上游返回了非 JSON 响应，无法解析模型列表。");
  }
  return parseModelList(payload);
}
