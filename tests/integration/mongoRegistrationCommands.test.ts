import {
  db,
  test,
  check,
  equal,
  player,
  season,
  uuid,
  mockMinecraft,
  restoreMinecraft,
  barrier,
  rejects,
} from "./mongoFixtures";
import { GameInstance } from "../../src/database/GameInstance";
import { RegistrationIdentity } from "../../src/database/RegistrationIdentity";
import { PrismaUtils } from "../../src/util/PrismaUtils";
import RegisterCommand from "../../src/commands/RegisterCommand";
import MassRegisterCommand from "../../src/commands/MassRegisterCommand";
import TeamCommand from "../../src/commands/TeamCommand";
import PunishCommand from "../../src/commands/PunishCommand";
import {
  FakeGuild,
  FakeGuildMember,
  createChatInputInteraction,
} from "../framework/mocks";
import { ConfigManager } from "../../src/ConfigManager";
import { eventService as events } from "../../src/logic/EventService";
import { Guild } from "discord.js";

test("registration commands normal and mass overlap punished players and organiser nickname", async () => {
  await season(103);
  const game = GameInstance.getInstance();
  game.beginConfirmedAnnouncement();
  const a = await player(130),
    b = await player(131),
    banned = await player(132);
  await db.playerPunishment.create({
    data: {
      playerId: banned.id,
      reasons: ["Synthetic"],
      strikeCount: 1,
      punishmentDates: [new Date("2020-01-01")],
      punishmentExpiry: new Date("2099-01-01"),
    },
  });
  const config = ConfigManager.getConfig();
  const guild = new FakeGuild();
  const organiser = guild.addMember(
    new FakeGuildMember(a.discordSnowflake, [config.roles.organiserRole])
  );
  organiser.manageable = false;
  guild.addMember(new FakeGuildMember(b.discordSnowflake));
  guild.addMember(new FakeGuildMember(banned.discordSnowflake));
  const options = {
    guild: guild as unknown as Guild,
    member: organiser,
    channelId: config.channels.registration,
  };
  const team = new TeamCommand();
  const normal = new RegisterCommand(team);
  const mass = new MassRegisterCommand();
  const one = createChatInputInteraction(a.discordSnowflake, {
    ...options,
    strings: { ingamename: a.latestIGN },
  });
  const many = createChatInputInteraction(a.discordSnowflake, {
    ...options,
    strings: {
      playerlist: [a.latestIGN, b.latestIGN, banned.latestIGN].join(" "),
    },
  });
  // Block the shared roster queue until both commands can prepare independently.
  const hold = barrier(),
    entered = barrier();
  const locked = team.runRosterOperation(async () => {
    entered.release();
    await hold.promise;
  });
  await entered.promise;
  mockMinecraft([
    [130, "Player130"],
    [131, "Player131"],
    [132, "Player132"],
  ]);
  try {
    const bothQueued = barrier();
    let enqueued = 0;
    const run = team.runRosterOperation.bind(team);
    team.runRosterOperation = <T>(fn: () => Promise<T>) => {
      if (++enqueued === 2) bothQueued.release();
      return run(fn);
    };
    const work = Promise.all([normal.execute(one), mass.execute(many)]);
    try {
      await Promise.race([
        bothQueued.promise,
        work.then(() => {
          throw new Error("Both registrations did not queue");
        }),
      ]);
    } finally {
      hold.release();
    }
    await locked;
    await work;
    equal(
      game
        .getPlayers()
        .map((p) => p.discordSnowflake)
        .sort(),
      [a.discordSnowflake, b.discordSnowflake].sort(),
      "Normal and mass register each eligible player once"
    );
    equal(
      await db.playerStats.count({ where: { playerId: { in: [a.id, b.id] } } }),
      2,
      "Exactly one stats row per admitted player"
    );
    equal(
      await db.playerStats.count({ where: { playerId: banned.id } }),
      0,
      "Banned player not admitted"
    );
    const text = JSON.stringify([one.replies, many.replies]);
    check(
      text.includes("currently banned"),
      "Mass register reports punishment"
    );
    check(
      !text.includes("nickname could not be updated"),
      "Unmanageable organiser not reported as failure"
    );
    // Force the normal organiser registration path to run after the mass race.
    game.reset();
    game.beginConfirmedAnnouncement();
    const again = createChatInputInteraction(a.discordSnowflake, {
      ...options,
      strings: { ingamename: a.latestIGN },
    });
    await normal.execute(again);
    check(
      JSON.stringify(again.replies).includes("successfully registered"),
      "Organiser normal registration succeeds"
    );
    check(
      !JSON.stringify(again.replies).includes("nickname could not be updated"),
      "Hierarchy skip is silent"
    );
    equal(organiser.nickname, null, "Unmanageable nickname untouched");
  } finally {
    hold.release();
    restoreMinecraft();
    game.reset();
    TeamCommand.instance = undefined;
  }
});

test("registration cross event ownership race and punishment admission lock", async () => {
  await season(104);
  const game = GameInstance.getInstance();
  game.beginConfirmedAnnouncement();
  const a = await player(140, false),
    b = await player(141, false),
    banned = await player(142);
  const event = await events.create("cross-registration", a.discordSnowflake, {
    title: "Cross test",
    description: "Synthetic",
    terms: "Agree",
  });
  await events.open(event.guildId, event.id);
  const opened = await events.get(event.guildId, event.id);
  mockMinecraft([
    [140, "Shared140"],
    [142, "Player142"],
  ]);
  try {
    const results = await Promise.allSettled([
      game.addPlayerByDiscordId(a.discordSnowflake, "Shared140"),
      events.signup(event.guildId, event.id, b.discordSnowflake, {
        answers: {},
        formRevision: opened.formRevision,
        acceptedTerms: true,
        minecraftUsername: "Shared140",
      }),
    ]);
    const gameAccepted =
      results[0].status === "fulfilled" && results[0].value.error === false;
    const eventAccepted = results[1].status === "fulfilled";
    check(
      gameAccepted !== eventAccepted,
      "Exactly one subsystem wins the identity claim"
    );
    equal(
      await db.player.count({ where: { primaryMinecraftAccount: uuid(140) } }),
      1,
      "Exactly one persisted account owner"
    );
    equal(
      await db.eventSignup.count({ where: { eventId: event.id } }),
      eventAccepted ? 1 : 0,
      "Only successful event claim persists"
    );
    equal(
      game.getPlayers().length,
      gameAccepted ? 1 : 0,
      "Only successful game claim admitted"
    );
    // Hold the same production lock used by the organiser punishment mutation.
    const hold = barrier(),
      entered = barrier();
    const ban = PrismaUtils.withPunishmentAdmission(banned.id, async () => {
      entered.release();
      await hold.promise;
      await db.playerPunishment.create({
        data: {
          playerId: banned.id,
          reasons: ["Concurrent ban"],
          strikeCount: 1,
          punishmentDates: [new Date()],
          punishmentExpiry: new Date("2099-01-01"),
        },
      });
    });
    await entered.promise;
    const register = game.addPlayerByDiscordId(
      banned.discordSnowflake,
      "Player142"
    );
    hold.release();
    await ban;
    const result = await register;
    check(
      result.error && result.error.includes("currently banned"),
      "Punishment blocks final roster admission"
    );
    check(
      !game.getPlayers().some((p) => p.playerId === banned.id),
      "Banned player absent from roster"
    );
  } finally {
    restoreMinecraft();
    game.reset();
  }
});

test("identity legacy uppercase UUID ownership and scenario failure after admission", async () => {
  await season(105);
  const game = GameInstance.getInstance();
  game.beginConfirmedAnnouncement();
  const owner = await player(150, false);
  const outsider = await player(151, false);
  const ownedUuid = "abcdefabcdefabcdefabcdefabcdefab";
  await db.player.update({
    where: { id: owner.id },
    data: {
      primaryMinecraftAccount: ownedUuid.toUpperCase(),
      latestIGN: "LegacyOwner",
    },
  });
  const other = await player(152);
  mockMinecraft([[152, "Player152"]]);
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, init) =>
    String(input).endsWith("/LegacyOwner")
      ? Response.json({ id: ownedUuid })
      : String(input).endsWith("/" + ownedUuid)
        ? Response.json({ id: ownedUuid, name: "LegacyOwner" })
        : fetch(input, init);
  const original = game.scenarios.onRegistrationChanged;
  try {
    const denied = await game.addPlayerByDiscordId(
      outsider.discordSnowflake,
      "LegacyOwner"
    );
    check(denied.error, "Case-insensitive primary owner blocks claim");
    equal(
      (await db.player.findUniqueOrThrow({ where: { id: outsider.id } }))
        .primaryMinecraftAccount,
      null,
      "Outsider identity unchanged"
    );
    game.scenarios.onRegistrationChanged = async () => {
      throw new Error("Synthetic scenario failure");
    };
    const admitted = await game.addPlayerByDiscordId(
      other.discordSnowflake,
      "Player152"
    );
    check(
      admitted.error === false && admitted.scenarioWarning,
      "Scenario failure is warning after admission"
    );
    equal(
      game.getPlayers().filter((p) => p.playerId === other.id).length,
      1,
      "Admitted player retained"
    );
    equal(
      await db.playerStats.count({ where: { playerId: other.id } }),
      1,
      "Admission stats persisted"
    );
  } finally {
    game.scenarios.onRegistrationChanged = original;
    restoreMinecraft();
    game.reset();
  }
});

test("punishment stale expunge and current expunge preserve concurrent history", async () => {
  const p = await player(160);
  const cmd = new PunishCommand();
  const config = ConfigManager.getConfig();
  const guild = new FakeGuild();
  const member = guild.addMember(
    new FakeGuildMember("punish-organiser", [config.roles.organiserRole])
  );
  const opts = { guild: guild as unknown as Guild, member };
  const invoke = (subcommand: string, reason?: string) =>
    createChatInputInteraction(member.id, {
      ...opts,
      subcommand,
      strings: {
        player: p.discordSnowflake,
        reason: reason ?? null,
        duration: "1d",
      },
    });
  await cmd.execute(invoke("add", "Original"));
  const menu = async (id: string) => {
    const interaction = invoke("expunge");
    interaction.editReply = async () => ({ id }) as any;
    await cmd.execute(interaction);
  };
  const select = (id: string) => {
    const effects: string[] = [];
    const interaction = {
      customId: "punish-expunge-select",
      guildId: guild.id,
      member,
      user: { id: member.id },
      message: { id },
      values: ["idx:0"],
      reply: async ({ content }: { content: string }) => {
        effects.push(content);
      },
      update: async ({ content }: { content: string }) => {
        effects.push(content);
      },
    };
    return { interaction: interaction as any, effects };
  };
  await menu("stale-menu");
  await cmd.execute(invoke("add", "Concurrent"));
  const stale = select("stale-menu");
  await cmd.handleSelectMenu(stale.interaction);
  check(
    stale.effects.some((t) => t.includes("history changed")),
    "Stale selection rejected"
  );
  let row = await db.playerPunishment.findFirstOrThrow({
    where: { playerId: p.id },
  });
  equal(
    row.reasons,
    ["Original", "Concurrent"],
    "Concurrent history preserved"
  );
  await menu("fresh-menu");
  const fresh = select("fresh-menu");
  await cmd.handleSelectMenu(fresh.interaction);
  row = await db.playerPunishment.findFirstOrThrow({
    where: { playerId: p.id },
  });
  equal(
    [row.strikeCount, row.reasons, row.punishmentDates.length],
    [1, ["Concurrent"], 1],
    "Current selection updates actual arrays and count"
  );
  check(
    row.punishmentExpiry && row.punishmentExpiry > new Date(),
    "Newer punishment expiry retained"
  );
  await cmd.handleSelectMenu(fresh.interaction);
  check(
    fresh.effects.some((t) => t.includes("expired")),
    "Consumed selection cannot replay"
  );
});
