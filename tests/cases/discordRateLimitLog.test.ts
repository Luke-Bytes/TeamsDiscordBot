import { EventEmitter } from "node:events";
import { REST, Routes } from "discord.js";
import { test } from "../framework/test";
import { assert } from "../framework/assert";
import { attachDiscordRateLimitLogging } from "../../src/util/DiscordRateLimitLog";

test("REST diagnostics distinguish proactive waits from actual 429s and redact routes", () => {
  const emitter = new EventEmitter();
  const originalWarn = console.warn;
  const lines: string[] = [];
  console.warn = (line) => lines.push(String(line));
  try {
    attachDiscordRateLimitLogging(emitter as any);
    const wait = {
      method: "PATCH",
      route: "/guilds/:id/members/:id",
      global: false,
      scope: "user",
      limit: 10,
      retryAfter: 6800,
      timeToReset: 6800,
      sublimitTimeout: 0,
      url: "https://secret.example/token",
      majorParameter: "secret",
    };
    emitter.emit("rateLimited", wait);
    emitter.emit("rateLimited", {
      ...wait,
      global: true,
      limit: 50,
      retryAfter: 500,
    });
    emitter.emit("rateLimited", {
      ...wait,
      method: "bad\nmethod",
      route: "/invites/secret-code",
      scope: "secret",
    });
    const request = {
      method: "PATCH",
      route: wait.route,
      path: "/guilds/private/members/private",
      data: { token: "secret" },
    };
    const headers = new Map([
      ["Retry-After", "2.5"],
      ["X-RateLimit-Scope", "shared"],
      ["X-RateLimit-Limit", "10"],
      ["X-RateLimit-Reset-After", "2.1"],
      ["X-RateLimit-Remaining", "8"],
    ]);
    emitter.emit("response", request, { status: 200, headers });
    emitter.emit("response", request, { status: 429, headers });
    assert(lines.length === 4, "Only wait and 429 diagnostics");
    assert(
      lines[0].includes(
        "kind=wait method=PATCH route=/guilds/:id/members/:id limit=10 retry_ms=6800"
      ),
      "Proactive wait fields"
    );
    assert(
      lines[1].includes("global=true") && lines[1].includes("limit=50"),
      "Global wait distinguished"
    );
    assert(
      lines[2].includes("route=[redacted-route]") &&
        lines[2].includes("method=unknown"),
      "Unexpected dynamic routes and methods redacted"
    );
    assert(
      lines[3].includes("kind=http_429") &&
        lines[3].includes("retry_ms=2500") &&
        lines[3].includes("scope=shared") &&
        lines[3].includes("sublimit_hint_ms=2500"),
      "HTTP 429 fields"
    );
    assert(
      !lines.join("").includes("secret") && !lines.join("").includes("private"),
      "Never print raw route, payload or URL"
    );
  } finally {
    console.warn = originalWarn;
  }
});

test("Installed REST manager serializes the warmed guild-member bucket with an offline transport", async () => {
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const releasePromise = new Promise<void>((resolve) => {
    release = resolve;
  });
  const rest = new REST({
    makeRequest: (async () => {
      calls++;
      active++;
      maxActive = Math.max(maxActive, active);
      if (calls === 2) {
        entered();
        await releasePromise;
      }
      active--;
      return new Response("{}", {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-RateLimit-Bucket": "offline-member-patch",
          "X-RateLimit-Limit": "10",
          "X-RateLimit-Remaining": "9",
          "X-RateLimit-Reset-After": "10",
        },
      });
    }) as any,
  }).setToken("offline-fixture-only");
  const move = (id: string) =>
    rest.patch(Routes.guildMember("123456789012345678", id), {
      body: { channel_id: "333333333333333333" },
    });
  const originalWarn = console.warn;
  const lines: string[] = [];
  console.warn = (line) => lines.push(String(line));
  let first: Promise<unknown> | undefined;
  let second: Promise<unknown> | undefined;
  try {
    attachDiscordRateLimitLogging(rest);
    await move("111111111111111111"); // Prime the learned bucket hash.
    first = move("222222222222222222");
    await enteredPromise;
    second = move("444444444444444444");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert(calls === 2, "Different members share the same guild bucket");
    release();
    await Promise.all([first, second]);
    assert(
      (calls as number) === 3 && maxActive === 1,
      "Actual installed handler dispatched one at a time"
    );
    assert(lines.length === 0, "Ordinary successful responses are silent");
  } finally {
    release();
    await Promise.allSettled([first, second]);
    rest.clearHashSweeper();
    rest.clearHandlerSweeper();
    console.warn = originalWarn;
  }
});
