/**
 * Browser-facing Content Security Policy shared by the login page and the built
 * Web client. Kept in its own module so the static server and the gateway do not
 * form an import cycle.
 *
 * The page needs one inline script and one inline stylesheet, so those are
 * allowed from self and inline; everything else stays closed.
 */
export const WEB_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
