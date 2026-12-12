import type { Client } from "discord.js";

type Rest = Client["rest"];

// The REST bucket route can still contain invite codes, custom path segments,
// etc. Only log explicitly known templates, never the original URL.
const SAFE_ROUTES = new Set([
  "/guilds/:id",
  "/guilds/:id/members/:id",
  "/guilds/:id/members/@me",
  "/guilds/:id/members/:id/roles/:id",
  "/guilds/:id/voice-states/:id",
  "/guilds/:id/voice-states/@me",
  "/guilds/:id/members",
  "/guilds/:id/roles",
  "/guilds/:id/roles/:id",
  "/guilds/:id/channels",
  "/channels/:id",
  "/channels/:id/permissions/:id",
  "/channels/:id/messages",
  "/channels/:id/messages/:id",
  "/channels/:id/messages/:id/Delete Old Message",
  "/channels/:id/messages/bulk-delete",
  "/channels/:id/messages/:id/reactions/:reaction",
  "/interactions/:id/:token/callback",
  "/webhooks/:id/:token",
  "/webhooks/:id/:token/messages/:id",
  "/webhooks/:id/:token/messages/@original",
  "/applications/:id/commands",
  "/applications/:id/guilds/:id/commands",
  "/gateway/bot",
  "/users/:id",
  "/users/@me",
]);

const safeRoute = (route: string) =>
  SAFE_ROUTES.has(route) ? route.replace(/ /g, "_") : "[redacted-route]";
const safeMethod = (method: string) =>
  typeof method === "string" &&
  /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i.test(method)
    ? method.toUpperCase()
    : "unknown";
const safeScope = (scope: unknown) =>
  scope === "user" || scope === "shared" || scope === "global"
    ? scope
    : "unknown";
const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : "unknown";
const headerNumber = (value: string | null, scale = 1) =>
  value !== null && /^\d+(?:\.\d+)?$/.test(value)
    ? number(Number(value) * scale)
    : "unknown";

export function attachDiscordRateLimitLogging(rest: Rest): void {
  // In @discordjs/rest 2.4.3 this event is emitted before proactive waits,
  // not for every 429. The public response event separately observes 429s.
  rest.on("rateLimited", (data) => {
    console.warn(
      `event=discord.rate_limit kind=wait method=${safeMethod(data.method)} route=${safeRoute(data.route)} limit=${number(data.limit)} retry_ms=${number(data.retryAfter)} reset_ms=${number(data.timeToReset)} global=${data.global === true} scope=${safeScope(data.scope)} sublimit_ms=${number(data.sublimitTimeout)}`
    );
  });
  rest.on("response", (request, response) => {
    if (response.status !== 429) return;
    const headers = response.headers;
    const scope = safeScope(headers.get("X-RateLimit-Scope"));
    const global = scope === "global" || headers.has("X-RateLimit-Global");
    const retry = headerNumber(headers.get("Retry-After"), 1000);
    const remaining = headerNumber(headers.get("X-RateLimit-Remaining"));
    // Positive remaining allowance alongside a route 429 suggests a
    // sublimit. This is an observed hint, not an internal handler timeout.
    const sublimitHint =
      !global && typeof remaining === "number" && remaining > 0
        ? retry
        : "unknown";
    console.warn(
      `event=discord.rate_limit kind=http_429 method=${safeMethod(request.method)} route=${safeRoute(request.route)} limit=${headerNumber(headers.get("X-RateLimit-Limit"))} retry_ms=${retry} reset_ms=${headerNumber(headers.get("X-RateLimit-Reset-After"), 1000)} global=${global} scope=${scope} sublimit_hint_ms=${sublimitHint}`
    );
  });
}
