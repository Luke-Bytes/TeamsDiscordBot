import { test } from "../framework/test";
import { virtualTimerTest } from "../framework/virtualTimers";
import { assert, assertEqual } from "../framework/assert";
import {
  MinecraftMaintenanceCooldown,
  MojangAPI,
} from "../../src/api/MojangAPI";
import VerifyCommand from "../../src/commands/VerifyCommand";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import { prismaClient } from "../../src/database/prismaClient";
import { FakeGuild, createChatInputInteraction } from "../framework/mocks";

// The legacy end-to-end tests replace this static method without restoring it.
// Capture the real implementation at module load, before the runner executes tests.
const realUsernameToUUID = MojangAPI.usernameToUUID;
const realUUIDToUsername = MojangAPI.uuidToUsername;

test("maintenance profile verification stops on long Retry-After without retry or fallback", async () => {
  const oldFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(null, {
      status: 429,
      headers: { "Retry-After": "120" },
    });
  };
  try {
    let blocked = false;
    try {
      await realUUIDToUsername.call(MojangAPI, "ab12".repeat(8), true, {
        maintenance: true,
      });
    } catch (error) {
      blocked = error instanceof MinecraftMaintenanceCooldown;
    }
    assert(blocked, "Long cooldown stops maintenance");
    assertEqual(calls, 1, "No retry or fallback during explicit cooldown");
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("Mojang 404 is a definite not-found without a third-party fallback", async () => {
  const oldFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as any).fetch = async () => {
    calls++;
    return { status: 404, ok: false };
  };
  try {
    const result = await MojangAPI.lookupUsername("Missing404Name");
    assertEqual(result.status, "notFound", "Authoritative 404 means not found");
    assertEqual(calls, 1, "No third-party lookup after definitive Mojang 404");
  } finally {
    (globalThis as any).fetch = oldFetch;
  }
});

test("Mojang 429 followed by fallback 404 remains unavailable", async () => {
  const oldFetch = globalThis.fetch;
  let primary = 0;
  (globalThis as any).fetch = async (input: string) => {
    if (String(input).includes("api.mojang.com")) {
      primary++;
      return { status: 429, ok: false, headers: { get: () => "0" } };
    }
    return { status: 404, ok: false };
  };
  try {
    const result = await MojangAPI.lookupUsername("Outage429Name");
    assertEqual(primary, 2, "Transient status should retry once");
    assertEqual(
      result.status,
      "unavailable",
      "Third-party miss does not prove absence"
    );
  } finally {
    (globalThis as any).fetch = oldFetch;
  }
});

virtualTimerTest(
  "Mojang timeout and fallback failure never return a UUID",
  async () => {
    const oldFetch = globalThis.fetch;
    (globalThis as any).fetch = async () => {
      throw new Error("offline");
    };
    try {
      const result = await MojangAPI.lookupUsername("TimeoutName");
      assertEqual(
        result.status,
        "unavailable",
        "Network failure must stay unknown"
      );
      assertEqual(
        await realUsernameToUUID.call(MojangAPI, "TimeoutName"),
        null,
        "Registration compatibility API should never invent a UUID"
      );
    } finally {
      (globalThis as any).fetch = oldFetch;
    }
  }
);

test("verification does not ping a departed registered Minecraft account", async () => {
  const oldGet = DiscordUtil.getGuildMember;
  const oldLookup = MojangAPI.lookupUsername;
  const oldFind = prismaClient.player.findMany;
  let ambiguous = false;
  (DiscordUtil as any).getGuildMember = () => ({
    roles: { cache: { has: () => true } },
  });
  (MojangAPI as any).lookupUsername = async () => ({
    status: "found",
    uuid: "0123456789abcdef0123456789abcdef",
  });
  (prismaClient.player as any).findMany = async (args: any) => {
    assertEqual(
      args.where.primaryMinecraftAccount.mode,
      "insensitive",
      "Legacy UUID casing is recognised"
    );
    assertEqual(args.take, 2, "Detect ambiguous current account claims");
    const profile = { discordSnowflake: "12345", latestIGN: "Known" };
    return ambiguous
      ? [profile, { ...profile, discordSnowflake: "67890" }]
      : [profile];
  };
  try {
    const interaction = createChatInputInteraction("9000", {
      guild: new FakeGuild() as any,
      strings: { names: "Known" },
      booleans: { pingplayers: true },
    });
    await new VerifyCommand().execute(interaction);
    const response: any = interaction.replies.find(
      (r: any) => r.type === "editReply"
    )?.payload;
    assert(
      response?.content.includes("no longer in server"),
      "Departed profile must be labelled correctly"
    );
    assert(
      !response.content.includes("<@12345>"),
      "Departed user must not be mentioned"
    );
    assertEqual(
      response.allowedMentions.users.length,
      0,
      "No departed ping should be allowed"
    );
    ambiguous = true;
    const conflict = createChatInputInteraction("9000", {
      guild: new FakeGuild() as any,
      strings: { names: "Known" },
      booleans: { pingplayers: true },
    });
    await new VerifyCommand().execute(conflict);
    const warning = conflict.replies.find(
      (r: any) => r.type === "editReply"
    )?.payload;
    assert(
      warning?.content.includes("Conflicting current account links"),
      "Ambiguous current UUID claims require review"
    );
    assertEqual(
      warning.allowedMentions.users.length,
      0,
      "Ambiguous claims cannot ping an arbitrary owner"
    );
  } finally {
    (DiscordUtil as any).getGuildMember = oldGet;
    (MojangAPI as any).lookupUsername = oldLookup;
    (prismaClient.player as any).findMany = oldFind;
  }
});
