import { OAUTH_CSRF_COOKIE, OAUTH_SESSION_COOKIE } from "../../src/mira/oauth.mjs";

export function browserHeaders(sid) {
  const csrf = "C".repeat(43);
  return {
    cookie: `${OAUTH_SESSION_COOKIE}=${sid}; ${OAUTH_CSRF_COOKIE}=${csrf}`,
    "x-csrf-token": csrf,
  };
}
