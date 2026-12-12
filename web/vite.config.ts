import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The production app is served from the same origin as `/v1` and `/oauth`.
// Relative asset URLs keep the build portable for the AGT-122 static host.
// During local development an optional proxy target forwards the same paths to
// a running Cloud Pi gateway, so the browser still makes same-origin requests.
const proxyTarget = process.env.CLOUD_PI_DEV_API;

export default defineConfig({
  base: "./",
  plugins: [react()],
  server: {
    port: 5173,
    proxy: proxyTarget
      ? {
          "/v1": { target: proxyTarget, changeOrigin: false },
          "/oauth": { target: proxyTarget, changeOrigin: false },
        }
      : undefined,
  },
});
