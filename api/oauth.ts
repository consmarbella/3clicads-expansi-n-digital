import type { IncomingMessage, ServerResponse } from "node:http";
import app from "../oauth-app/server.js";

const allowed = new Set([
  "api/generate-campaign","api/audit-copy","api/sanitize-payload",
  "api/google-ads/env-status","api/google-ads/session","api/google-ads/accounts",
  "api/google-ads/disconnect","api/google-ads/publish","api/google-oauth/start",
  "auth/callback","api/health"
]);

export default function handler(req: IncomingMessage, res: ServerResponse) {
  const u = new URL(req.url || "/", "https://www.3clicads.com");
  const route = u.pathname.startsWith("/oauth/") ? u.pathname.slice(7) : u.searchParams.get("oauth_route");
  if (!route || !allowed.has(route)) {
    res.statusCode = 404; res.end("Not found"); return;
  }
  if (route === "api/health") {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify({ok:true, service:"3clicads-oauth", authConfigured: Boolean(process.env.GOOGLE_ADS_CLIENT_ID && process.env.GOOGLE_ADS_CLIENT_SECRET), adsConfigured: Boolean(process.env.GOOGLE_ADS_DEVELOPER_TOKEN)}));
    return;
  }
  u.searchParams.delete("oauth_route");
  req.url = "/" + route + u.search;
  res.setHeader("Cache-Control","no-store");
  return app(req as any, res as any);
}
