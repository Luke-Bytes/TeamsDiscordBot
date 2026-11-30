import { SeasonType, Team } from "@prisma/client";
import { MessageFlags } from "discord.js";
import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import { createChatInputInteraction } from "../framework/mocks";
import { Channels } from "../../src/Channels";
import HistoryCommand from "../../src/commands/HistoryCommand";
import { prismaClient } from "../../src/database/prismaClient";
import { SeasonService } from "../../src/database/SeasonService";
import { PrismaUtils } from "../../src/util/PrismaUtils";

test("history lifecycle schedules fixed deletion, sliding bot-channel expiry and safe failure cleanup", async () => {
  const original = {
    find: PrismaUtils.findPlayer,
    active: SeasonService.getActiveSeason,
    transaction: prismaClient.$transaction,
    channel: Channels.botCommands,
    now: Date.now,
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout,
  };
  const command = new HistoryCommand();
  let now = 1000;
  let noMatches = false;
  let dbError = false;
  let activeSeason = 7;
  const timers = new Map<any, { fn: () => Promise<void>; due: number }>();
  const messages = new Map<string, any>();
  function slash(id: string, channelId: string, player?: string) {
    const message = {
      id,
      deletions: 0,
      edits: [] as any[],
      delete: async () => {
        message.deletions++;
      },
      edit: async (payload: any) => {
        message.edits.push(payload);
      },
    };
    messages.set(id, message);
    const interaction = createChatInputInteraction("owner", {
      channelId,
      strings: { player: player ?? null },
    }) as any;
    interaction.user.displayAvatarURL = () => undefined;
    interaction.client = { users: { cache: new Map() } };
    interaction.fetchReply = async () => message;
    interaction.editReply = async (payload: any) => {
      interaction.replies.push(payload);
      return message;
    };
    return { interaction, message };
  }
  function button(id: string, customId: string) {
    const replies: any[] = [];
    const i = {
      customId,
      user: { id: "owner" },
      message: messages.get(id),
      replies,
      deferred: false,
      replied: false,
      reply: async (p: any) => {
        replies.push(p);
      },
      followUp: async (p: any) => {
        replies.push(p);
      },
      deferUpdate: async () => {
        replies.push("deferred");
      },
      update: async (p: any) => {
        replies.push(p);
      },
    };
    return i;
  }
  async function advance(to: number) {
    now = to;
    for (const [timer, entry] of [...timers]) {
      if (entry.due <= now) {
        timers.delete(timer);
        await entry.fn();
      }
    }
  }
  try {
    Date.now = () => now;
    global.setTimeout = ((fn: () => Promise<void>, ms: number) => {
      const timer = { unref: () => {} };
      timers.set(timer, { fn, due: now + ms });
      return timer;
    }) as unknown as typeof setTimeout;
    global.clearTimeout = ((timer: any) => {
      timers.delete(timer);
    }) as typeof clearTimeout;
    Channels.botCommands = { id: "bot" } as any;
    PrismaUtils.findPlayer = (async (id: string) =>
      id === "unknown"
        ? null
        : {
            id: "stable",
            discordSnowflake: "owner",
            latestIGN: "Current",
          }) as any;
    SeasonService.getActiveSeason = (async () =>
      activeSeason
        ? {
            id: "season" + activeSeason,
            number: activeSeason,
            type: SeasonType.RANKED,
          }
        : null) as any;
    prismaClient.$transaction = (async (fn: any) => {
      if (dbError) throw new Error("Fixture DB unavailable");
      return fn({
        gameParticipation: {
          findMany: async (args: any) =>
            noMatches || args.where.game.OR
              ? []
              : [1, 2, 3].map((day) => ({
                  gameId: "game" + day,
                  ignUsed: "Historical",
                  team: Team.RED,
                  captain: false,
                  mvp: false,
                  game: {
                    startTime: new Date(Date.UTC(2026, 0, day, 18)),
                    endTime: new Date(Date.UTC(2026, 0, day, 19)),
                    winner: Team.RED,
                    eloRated: false,
                    settings: { map: "DUELSTAL" },
                  },
                })),
        },
        eloHistory: { findMany: async () => [] },
      });
    }) as any;
    const outside = slash("outside", "general", "Current");
    await command.execute(outside.interaction);
    assertEqual(timers.size, 1, "One timer after publishing");
    assertEqual(
      [...timers.values()][0].due,
      121000,
      "Exactly 120 seconds after posting"
    );
    activeSeason = 8;
    now += 1000;
    const oldest = button("outside", "history_oldest");
    await command.handleButtonPress(oldest as any);
    assertEqual(
      oldest.replies[0].embeds[0].toJSON().footer.text,
      "Match 3 of 3 · Season 7",
      "Oldest retains season snapshot"
    );
    now += 500;
    const newer = button("outside", "history_newer");
    await command.handleButtonPress(newer as any);
    assertEqual(
      newer.replies[0].embeds[0].toJSON().footer.text,
      "Match 2 of 3 · Season 7",
      "Newer"
    );
    assertEqual(
      [...timers.values()][0].due,
      121000,
      "Navigation cannot extend outside lifetime"
    );
    await advance(120999);
    assertEqual(outside.message.deletions, 0, "Not deleted early");
    await advance(121000);
    assertEqual(outside.message.deletions, 1, "Deleted at deadline");
    assertEqual(timers.size, 0, "Timer removed");
    const expired = button("outside", "history_latest");
    await command.handleButtonPress(expired as any);
    assertEqual(
      expired.replies[0].flags,
      MessageFlags.Ephemeral,
      "Expired reply"
    );

    const inside = slash("inside", "bot");
    await command.execute(inside.interaction);
    const firstDeadline = [...timers.values()][0].due;
    assertEqual(firstDeadline, now + 1800000, "30-minute navigation TTL");
    now += 500;
    let finish!: () => void;
    const click = button("inside", "history_older");
    click.update = async () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    const pending = command.handleButtonPress(click as any);
    const simultaneous = button("inside", "history_oldest");
    await command.handleButtonPress(simultaneous as any);
    assertEqual(
      simultaneous.replies[0],
      "deferred",
      "Concurrent click safely acknowledged"
    );
    finish();
    await pending;
    const refreshed = [...timers.values()][0].due;
    assertEqual(
      refreshed,
      firstDeadline + 500,
      "Bot-channel activity refreshes TTL"
    );
    await advance(refreshed);
    assertEqual(
      inside.message.deletions,
      0,
      "Bot channel message stays visible"
    );
    assertEqual(
      inside.message.edits[0].components.length,
      0,
      "Expired controls removed"
    );

    const manual = slash("manual", "general");
    await command.execute(manual.interaction);
    command.removeMessageSession("manual");
    assertEqual(timers.size, 0, "Manual deletion cancels timer");
    const restarted = button("manual", "history_latest");
    await new HistoryCommand().handleButtonPress(restarted as any);
    assertEqual(
      restarted.replies[0].flags,
      MessageFlags.Ephemeral,
      "Restart expires old controls"
    );

    const failed = slash("failed", "general");
    await command.execute(failed.interaction);
    const unknown = button("failed", "history_older");
    unknown.update = async () => {
      unknown.deferred = true;
      throw { code: 10008 };
    };
    await command.handleButtonPress(unknown as any);
    assertEqual(
      unknown.replies[0].flags,
      MessageFlags.Ephemeral,
      "No public failure edit"
    );
    assertEqual(timers.size, 0, "Unknown message removes session");

    const invalidPlayer = slash("invalid", "bot", "unknown");
    await command.execute(invalidPlayer.interaction);
    assert(
      String(invalidPlayer.interaction.replies[0]).includes("Player not found"),
      "Unknown player"
    );
    activeSeason = 0;
    const inactive = slash("inactive", "bot");
    await command.execute(inactive.interaction);
    assert(
      String(inactive.interaction.replies[0]).includes("no active season"),
      "No active season"
    );
    activeSeason = 9;
    noMatches = true;
    const empty = slash("empty", "bot");
    await command.execute(empty.interaction);
    assert(
      String(empty.interaction.replies[0]).includes("No completed matches"),
      "No history is not a registration issue"
    );
    noMatches = false;
    dbError = true;
    const failure = slash("db", "bot");
    await command.execute(failure.interaction);
    assert(
      failure.interaction.replies[0].content.includes("try again later"),
      "Friendly DB failure"
    );
    assertEqual(timers.size, 0, "Failures do not retain sessions");

    dbError = false;
    for (let n = 0; n < 100; n++) {
      await command.execute(slash("bounded-" + n, "bot").interaction);
    }
    assertEqual(timers.size, 100, "Active sessions have a fixed upper bound");
    const overflow = slash("overflow", "bot");
    await command.execute(overflow.interaction);
    assert(
      String(overflow.interaction.replies[0]).includes("busy"),
      "Capacity is rejected gracefully"
    );
    assertEqual(timers.size, 100, "Overflow does not retain another session");
    await advance(now + 1800000);
    assertEqual(timers.size, 0, "Expired sessions release capacity");
    const reopened = slash("reopened", "bot");
    await command.execute(reopened.interaction);
    assertEqual(timers.size, 1, "Released capacity is usable");
  } finally {
    for (const id of messages.keys()) command.removeMessageSession(id);
    PrismaUtils.findPlayer = original.find;
    SeasonService.getActiveSeason = original.active;
    prismaClient.$transaction = original.transaction;
    Channels.botCommands = original.channel;
    Date.now = original.now;
    global.setTimeout = original.setTimeout;
    global.clearTimeout = original.clearTimeout;
  }
});
