const CONVERSATION_ID_PATTERN = /^c-[0-9]{8}T[0-9]{6}-[a-z0-9]{6}$/;
const RUN_ID_PATTERN = /^r-[0-9]{8}T[0-9]{6}-[a-z0-9]{6}$/;
const MEMORY_ID_PATTERN = /^m-[0-9]{8}T[0-9]{6}-[a-z0-9]{6}$/;

export function createClientRequestId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return `web-${hex}`;
}

export function conversationPathId(value: string): string {
  if (!CONVERSATION_ID_PATTERN.test(value)) throw new Error("invalid conversation id");
  return encodeURIComponent(value);
}

export function runPathId(value: string): string {
  if (!RUN_ID_PATTERN.test(value)) throw new Error("invalid run id");
  return encodeURIComponent(value);
}

export function memoryPathId(value: string): string {
  if (!MEMORY_ID_PATTERN.test(value)) throw new Error("invalid memory id");
  return encodeURIComponent(value);
}
