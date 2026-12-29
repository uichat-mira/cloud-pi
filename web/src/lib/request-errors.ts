import { HttpError } from "../api/client";
import { describeNetworkError, type ErrorInfo } from "./errors";

export function errorInfo(error: unknown): ErrorInfo {
  if (error instanceof HttpError) return error.info;
  return describeNetworkError();
}

export function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
