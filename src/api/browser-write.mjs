import { OAUTH_CSRF_COOKIE, OAUTH_CSRF_TOKEN_PATTERN, readCookie } from "../mira/oauth.mjs";

/** Only same-origin Web clients use this policy. Native clients use their own tickets. */
export function browserWriteAllowed(headers, publicOrigin) {
  if (typeof headers?.origin !== "string" || headers.origin !== publicOrigin) return false;
  const token = readCookie(headers.cookie, OAUTH_CSRF_COOKIE);
  return OAUTH_CSRF_TOKEN_PATTERN.test(token ?? "") && headers["x-csrf-token"] === token;
}
