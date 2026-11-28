import { PrismaClient } from "@prisma/client";
import {
  db,
  test,
  equal,
  check,
  player,
  season,
  barrier,
  rejects,
} from "./mongoFixtures";
import { SeasonService } from "../../src/database/SeasonService";
import { Channels } from "../../src/Channels";
import {
  EventService,
  eventService as events,
} from "../../src/logic/EventService";
import { syncEventDiscord } from "../../src/logic/EventDiscordSync";
import { ConfigManager } from "../../src/ConfigManager";

test("event role and promotion retry after Discord success and database acknowledgement failure", async () => {
  const guild = "ack-failure-guild";
  const p = await player(520),
    reserve = await player(521);
  const event = await events.create(guild, p.discordSnowflake, {
    title: "Acknowledgement regression",
    description: "Synthetic",
    terms: "Agree",
    capacity: 1,
  });
  await events.open(guild, event.id);
  const form = {
    answers: {},
    acceptedTerms: true,
    formRevision: (await events.get(guild, event.id)).formRevision,
  };
  await events.signup(guild, event.id, p.discordSnowflake, form);
  const row = await events.signup(
    guild,
    event.id,
    reserve.discordSnowflake,
    form
  );
  equal(row.status, "RESERVE", "Initial reserve");
  await events.withdraw(guild, event.id, p.discordSnowflake);
  const config = ConfigManager.getConfig();
  const oldRole = config.roles.eventParticipantRole;
  const delegate = db.eventSignup;
  const original = delegate.updateMany;
  let roleFailures = 0,
    dmFailures = 0;
  const effects: string[] = [];
  config.roles.eventParticipantRole = "synthetic-role";
  delegate.updateMany = (async (args: any) => {
    if (args.data.roleSyncPending === false && roleFailures++ === 0)
      throw new Error("Synthetic role acknowledgement failure");
    if (args.data.promotionPending === false && dmFailures++ === 0)
      throw new Error("Synthetic DM acknowledgement failure");
    return original.call(delegate, args);
  }) as typeof original;
  const client = {
    guilds: {
      fetch: async () => ({
        members: {
          fetch: async ({ user }: { user: string }) => ({
            roles: {
              add: async () => {
                effects.push("add:" + user);
              },
              remove: async () => {
                effects.push("remove:" + user);
              },
            },
          }),
        },
      }),
    },
    users: {
      fetch: async (user: string) => ({
        send: async () => {
          effects.push("dm:" + user);
        },
      }),
    },
  } as any;
  try {
    await syncEventDiscord(client, guild);
    check(
      roleFailures > 0 && dmFailures > 0,
      "Both acknowledgement failures reached"
    );
    equal(
      await db.eventSignup.count({
        where: { eventId: event.id, roleSyncPending: true },
      }),
      1,
      "Unacknowledged role work pending"
    );
    check(
      (await db.eventSignup.findUniqueOrThrow({ where: { id: row.id } }))
        .promotionPending,
      "Successful DM still pending"
    );
    const firstEffects = [...effects];
    equal(
      firstEffects.filter((e) => e.startsWith("dm:")),
      ["dm:" + reserve.discordSnowflake],
      "One initial promotion DM"
    );
    await syncEventDiscord(client, guild);
    equal(
      await db.eventSignup.count({
        where: {
          eventId: event.id,
          OR: [{ roleSyncPending: true }, { promotionPending: true }],
        },
      }),
      0,
      "Retries drain all work"
    );
    equal(
      effects.filter((e) => e.startsWith("dm:")).length,
      2,
      "Unacknowledged DM may be delivered twice"
    );
    equal(
      effects.filter((e) => !e.startsWith("dm:")).length,
      3,
      "Only failed role acknowledgement retried"
    );
    const count = effects.length;
    await syncEventDiscord(client, guild);
    equal(effects.length, count, "No repeat after durable acknowledgement");
    equal(
      (await db.eventSignup.findUniqueOrThrow({ where: { id: row.id } }))
        .status,
      "CONFIRMED",
      "Promotion remains confirmed"
    );
  } finally {
    delegate.updateMany = original;
    config.roles.eventParticipantRole = oldRole;
  }
});

test("event capacity mutation retries real competing transaction", async () => {
  const guild = "capacity-conflict-guild";
  const players = await Promise.all([540, 541, 542].map((n) => player(n)));
  const event = await events.create(guild, players[0].discordSnowflake, {
    title: "Capacity conflict",
    description: "Synthetic",
    terms: "Agree",
    capacity: 1,
  });
  await events.open(guild, event.id);
  const form = {
    answers: {},
    acceptedTerms: true,
    formRevision: (await events.get(guild, event.id)).formRevision,
  };
  await events.signup(guild, event.id, players[0].discordSnowflake, form);
  const reserve = await events.signup(
    guild,
    event.id,
    players[1].discordSnowflake,
    form
  );
  const entered = barrier(),
    release = barrier();
  let reads = 0;
  const client = new PrismaClient().$extends({
    query: {
      standaloneEvent: {
        async findFirst({ args, query }) {
          const result = await query(args);
          if (++reads === 1) {
            entered.release();
            await release.promise;
          }
          return result;
        },
      },
    },
  });
  const competing = new EventService(client as unknown as typeof db);
  const update = competing.update(guild, event.id, { capacity: 2 });
  try {
    await Promise.race([
      entered.promise,
      update.then(() => {
        throw new Error("Capacity transaction did not reach read barrier");
      }),
    ]);
    const newcomer = await events.signup(
      guild,
      event.id,
      players[2].discordSnowflake,
      form
    );
    equal(newcomer.status, "RESERVE", "Capacity still one during stale read");
    release.release();
    await update;
    check(reads >= 2, "Stale transaction actually retried");
    const rows = await db.eventSignup.findMany({
      where: { eventId: event.id },
    });
    equal(
      rows.filter((r) => r.status === "CONFIRMED").length,
      2,
      "Updated capacity not exceeded"
    );
    equal(
      rows.find((r) => r.id === reserve.id)?.status,
      "CONFIRMED",
      "Earlier reserve promoted first"
    );
    equal(
      rows.find((r) => r.id === newcomer.id)?.status,
      "RESERVE",
      "Newer reserve still waiting"
    );
    equal(
      (await events.get(guild, event.id)).capacity,
      2,
      "Capacity committed"
    );
  } finally {
    release.release();
    try {
      await update;
    } finally {
      await client.$disconnect();
    }
  }
});

test("season failed successor outbox write recovers without blocking game admission", async () => {
  const closing = await season(550);
  const originalChannel = Channels.announcements;
  const delegate = db.seasonAnnouncement;
  const upsert = delegate.upsert;
  let injected = false;
  delegate.upsert = (async (args: any) => {
    if (
      !injected &&
      args.create.seasonId === closing.id &&
      args.create.kind === "NEW_SEASON"
    ) {
      injected = true;
      throw new Error("Synthetic successor outbox failure");
    }
    return upsert.call(delegate, args);
  }) as typeof upsert;
  const messages: string[] = [];
  Channels.announcements = {
    send: async ({ content }: { content: string }) => {
      messages.push(content);
      return { id: String(messages.length) };
    },
  } as any;
  const recovery = SeasonService as unknown as {
    recoverClosures(): Promise<void>;
  };
  try {
    await rejects(
      SeasonService.closeActiveSeason("MANUAL", undefined, closing.id),
      /Synthetic successor outbox failure/
    );
    check(injected, "Failure reached real successor outbox write");
    const partial = await db.season.findUniqueOrThrow({
      where: { id: closing.id },
    });
    check(
      partial.lifecycleState === "CLOSED" &&
        partial.successorSeasonId &&
        !partial.recapProcessedAt &&
        !partial.titlesProcessedAt,
      "Durable interrupted closure"
    );
    equal(
      await db.seasonAnnouncement.count({ where: { seasonId: closing.id } }),
      0,
      "Failed outbox absent"
    );
    equal(
      await SeasonService.withGameAdmission((active) => active.id),
      partial.successorSeasonId,
      "Lifecycle queue releases for successor admission"
    );
    delegate.upsert = upsert;
    await recovery.recoverClosures();
    const repaired = await db.season.findUniqueOrThrow({
      where: { id: closing.id },
    });
    check(
      repaired.recapProcessedAt && repaired.titlesProcessedAt,
      "Recovery persists both checkpoints"
    );
    equal(
      repaired.successorSeasonId,
      partial.successorSeasonId,
      "No duplicate successor"
    );
    equal(
      await db.season.count({ where: { isActive: true } }),
      1,
      "One active season"
    );
    const blocks = await db.seasonAnnouncement.findMany({
      where: { seasonId: closing.id },
    });
    check(
      blocks.some((r) => r.kind === "NEW_SEASON"),
      "Recovered successor announcement"
    );
    await recovery.recoverClosures();
    equal(
      await db.seasonAnnouncement.count({ where: { seasonId: closing.id } }),
      blocks.length,
      "Repeated recovery creates no duplicate outbox"
    );
    await SeasonService.deliverPendingAnnouncements();
    equal(
      await db.seasonAnnouncement.count({
        where: { seasonId: closing.id, state: "PENDING" },
      }),
      0,
      "Recovered blocks delivered"
    );
    check(
      messages.length >= blocks.length,
      "Delivery reached Discord boundary"
    );
  } finally {
    delegate.upsert = upsert;
    Channels.announcements = originalChannel;
  }
});
