import { test } from "../framework/test";
import { assert } from "../framework/assert";
import RegisterCommand from "../../src/commands/RegisterCommand";
import TeamCommand from "../../src/commands/TeamCommand";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import {
  createChatInputInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import { ConfigManager } from "../../src/ConfigManager";
import { MojangAPI } from "../../src/api/MojangAPI";
import { prismaClient } from "../../src/database/prismaClient";
import { PrismaUtils } from "../../src/util/PrismaUtils";
import { DraftTeamPickingSession } from "../../src/logic/teams/DraftTeamPickingSession";
import { Channels } from "../../src/Channels";

const mockUUID = (name: string) =>
  Buffer.from(name).toString("hex").padEnd(32, "0").slice(0, 32);

// Keep these legacy registration fixtures self-contained; the new identity and
// nickname reads must not depend on a previous test leaving mocks installed.
function registrationTest(name: string, run: () => Promise<void>) {
  test(name, async () => {
    const db = prismaClient as any;
    const game = CurrentGameManager.getCurrentGame();
    const original = {
      byDiscord: db.player.byDiscordSnowflake,
      findFirst: db.player.findFirst,
      findRaw: db.player.findRaw,
      create: db.player.create,
      update: db.player.update,
      transaction: db.$transaction,
      profile: db.profile.findUnique,
      season: db.season,
      stats: db.playerStats,
      punishments: db.playerPunishment,
      name: MojangAPI.usernameToUUID,
      uuid: MojangAPI.uuidToUsername,
      team: TeamCommand.instance,
    };
    try {
      db.player.findFirst = async () => null;
      db.player.findRaw = async () => [];
      db.$transaction = async (work: any) =>
        work({
          player: {
            findRaw: (args: any) => db.player.findRaw(args),
            findUnique: ({ where }: any) =>
              db.player.byDiscordSnowflake(where.id.replace(/^db-/, "")),
            update: (args: any) => db.player.update(args),
          },
          eventSignup: { findMany: async () => [] },
          standaloneEvent: { findMany: async () => [] },
        });
      db.profile.findUnique = async () => null;
      db.season = {
        findFirst: async () => ({ id: "S1", number: 1, isActive: true }),
        findUnique: async () => ({ id: "S1", number: 1, isActive: true }),
      };
      db.playerStats = {
        findUnique: async () => ({ seasonId: "S1", elo: 1000 }),
        create: async ({ data }: any) => ({ ...data }),
      };
      db.playerPunishment = {
        findMany: async () => [],
        updateMany: async () => ({ count: 0 }),
        findFirst: async () => null,
        update: async () => {},
      };
      MojangAPI.uuidToUsername = async (id) =>
        Buffer.from(id, "hex").toString().replace(/\0+$/, "");
      await run();
    } finally {
      game.reset();
      TeamCommand.instance = original.team;
      db.player.byDiscordSnowflake = original.byDiscord;
      db.player.findFirst = original.findFirst;
      db.player.findRaw = original.findRaw;
      db.player.create = original.create;
      db.player.update = original.update;
      db.$transaction = original.transaction;
      db.profile.findUnique = original.profile;
      db.season = original.season;
      db.playerStats = original.stats;
      db.playerPunishment = original.punishments;
      MojangAPI.usernameToUUID = original.name;
      MojangAPI.uuidToUsername = original.uuid;
    }
  });
}

registrationTest(
  "Register blocks non-organiser from registering others and blocks duplicates",
  async () => {
    const teamCmd = new TeamCommand();
    const cmd = new RegisterCommand(teamCmd);
    const game = CurrentGameManager.getCurrentGame();
    game.reset();
    game.announced = true;
    const cfg = ConfigManager.getConfig();
    const guild = new FakeGuild() as any;

    // Stub Mojang and prisma with syntactically valid UUIDs.
    (MojangAPI as any).usernameToUUID = async (name: string) => mockUUID(name);
    const idToPlayer = new Map<string, any>();
    (prismaClient as any).player.byDiscordSnowflake = async (id: string) =>
      idToPlayer.get(id) || null;
    (prismaClient as any).player.update = async ({ where, data }: any) => {
      const rec = [...idToPlayer.values()].find(
        (record) => record.id === where.id
      );
      if (!rec) throw new Error("Missing player");
      return Object.assign(rec, data);
    };
    (prismaClient as any).player.create = async ({ data }: any) => {
      const rec = {
        id: `db-${data.discordSnowflake}`,
        discordSnowflake: data.discordSnowflake,
        minecraftAccounts: [],
        latestIGN: data.latestIGN ?? null,
        primaryMinecraftAccount: null,
      };
      idToPlayer.set(rec.discordSnowflake, rec);
      return rec;
    };
    (prismaClient as any).season = {
      findFirst: async () => ({ id: "S1", number: 1, isActive: true }),
      findUnique: async () => ({ id: "S1", number: 1, isActive: true }),
    };
    (prismaClient as any).playerStats = {
      findUnique: async () => ({ seasonId: "S1" }),
      create: async ({ data }: any) => ({ ...data }),
    };
    (prismaClient as any).playerPunishment = {
      findMany: async () => [],
      updateMany: async () => ({ count: 0 }),
      findFirst: async () => null,
      update: async () => {},
    };

    // Non-organiser tries to register another user
    const normal = new FakeGuildMember("U1") as any;
    guild.addMember(normal);
    const other = { id: "U2", username: "Other" } as any;
    let i = createChatInputInteraction("U1", {
      guild,
      channelId: cfg.channels.registration,
      strings: { ingamename: "PlayerX" },
      users: { discorduser: other },
    });
    await cmd.execute(i);
    let edit = i.replies.find((r) => r.type === "editReply");
    assert(
      !!edit && /do not have permission/.test(String(edit.payload?.content)),
      "Blocks non-organiser from registering others"
    );

    // Organiser registers self, then duplicate registration blocked
    const org = new FakeGuildMember("U3") as any;
    guild.addMember(org);
    await org.roles.add(cfg.roles.organiserRole);
    i = createChatInputInteraction("U3", {
      guild,
      channelId: cfg.channels.registration,
      strings: { ingamename: "PlayerY" },
    });
    await cmd.execute(i);
    assert(
      game.getPlayers().some((player) => player.discordSnowflake === "U3"),
      "Initial registration actually succeeds"
    );
    i = createChatInputInteraction("U3", {
      guild,
      channelId: cfg.channels.registration,
      strings: { ingamename: "PlayerY" },
    });
    await cmd.execute(i);
    edit = i.replies.find((r) => r.type === "editReply");
    assert(
      !!edit && /already registered/i.test(String(edit.payload?.content)),
      "Duplicate registration blocked"
    );
  }
);

for (const mode of ["finalized", "draft", "snake"] as const) {
  registrationTest(
    `Late registration is tracked and ${mode} teams can be finalised`,
    async () => {
      const teamCmd = new TeamCommand();
      const cmd = new RegisterCommand(teamCmd);
      const game = CurrentGameManager.getCurrentGame();
      game.reset();
      game.announced = true;
      if (mode === "finalized") game.changeHowTeamsDecided("RANDOMISED");
      const cfg = ConfigManager.getConfig();
      const guild = new FakeGuild() as any;
      const org = new FakeGuildMember("U9") as any;
      guild.addMember(org);
      await org.roles.add(cfg.roles.organiserRole);
      (MojangAPI as any).usernameToUUID = async (name: string) =>
        mockUUID(name);
      let created: any;
      (prismaClient as any).player.byDiscordSnowflake = async () =>
        created ?? null;
      (prismaClient as any).player.create = async ({ data }: any) =>
        (created = {
          id: `db-${data.discordSnowflake}`,
          discordSnowflake: data.discordSnowflake,
          minecraftAccounts: [],
          latestIGN: data.latestIGN ?? null,
          primaryMinecraftAccount: null,
        });
      (prismaClient as any).player.update = async ({ where, data }: any) => {
        if (!created || created.id !== where.id)
          throw new Error("Missing player");
        return Object.assign(created, data);
      };
      (prismaClient as any).season = {
        findFirst: async () => ({ id: "S1", number: 1, isActive: true }),
        findUnique: async () => ({ id: "S1", number: 1, isActive: true }),
      };
      (prismaClient as any).playerStats = {
        findUnique: async () => ({ seasonId: "S1" }),
        create: async ({ data }: any) => ({ ...data }),
      };
      (prismaClient as any).playerPunishment = {
        findMany: async () => [],
        updateMany: async () => ({ count: 0 }),
        findFirst: async () => null,
        update: async () => {},
      };

      const previousChannel = Channels.teamPicking;
      const channel = {
        id: "draft-channel",
        isSendable: () => true,
        messages: { fetch: async () => [] },
        send: async () => ({ edit: async () => {}, delete: async () => {} }),
      } as any;
      let session: DraftTeamPickingSession | undefined;
      try {
        Channels.teamPicking = channel;
        if (mode !== "finalized") {
          const player = (id: string, ignUsed: string, captain = false) =>
            ({ discordSnowflake: id, ignUsed, captain, elo: 1000 }) as any;
          game.teams.RED = [player("red", "RedCaptain", true)];
          game.teams.BLUE = [player("blue", "BlueCaptain", true)];
          game.teams.UNDECIDED = [
            player("original1", "OriginalOne"),
            player("original2", "OriginalTwo"),
          ];
          session = new DraftTeamPickingSession(mode);
          teamCmd.teamPickingSession = session;
          await session.initialize({ editReply: async () => {} } as any);
        }
        const i = createChatInputInteraction("U9", {
          guild,
          channelId: cfg.channels.registration,
          strings: { ingamename: "LateOne" },
        });
        await cmd.execute(i);
        const edit = i.replies.find((r) => r.type === "editReply");
        assert(
          !!edit &&
            /successfully registered/i.test(String(edit.payload?.content)),
          "Late registration succeeds"
        );
        assert(
          game.isLateSignup("U9"),
          "Authoritative roster marks the late signup"
        );
        if (session) {
          assert(
            session.lateSignups.length === 1,
            "Late signup is in the draft queue"
          );
          const captain =
            session.turn === "RED" ? session.redCaptain! : session.blueCaptain!;
          await session.handleMessage({
            channel,
            author: { id: captain.discordSnowflake, bot: false },
            mentions: { users: new Map() },
            content: "OriginalOne",
            delete: async () => {},
          } as any);
          assert(
            session.finishedPicking,
            "Draft finished with one legitimate late leftover"
          );
          await session.handleInteraction({
            customId: "draft-accept",
            guild,
            user: { id: "U9" },
            channel,
            deferUpdate: async () => {},
          } as any);
          assert(
            session.state === "finalized" && game.hasFinalizedPlayableTeams(),
            "Accept commits the complete draft"
          );
          assert(
            game.teams.RED.length === 2 && game.teams.BLUE.length === 2,
            "All original players assigned"
          );
          assert(
            game.teams.UNDECIDED.length === 1 &&
              game.teams.UNDECIDED[0].discordSnowflake === "U9",
            "Late leftover preserved exactly once"
          );
        }
      } finally {
        if (session) await session.cancelSession();
        Channels.teamPicking = previousChannel;
      }
    }
  );
}

registrationTest(
  "Register stays open during game start, play and after finish without joining a team",
  async () => {
    const game = CurrentGameManager.getCurrentGame();
    const cmd = new RegisterCommand(new TeamCommand());
    const cfg = ConfigManager.getConfig();
    const originalAddPlayer = game.addPlayerByDiscordId;
    const originalByDiscord = (prismaClient as any).player.byDiscordSnowflake;
    const originalFindMany = (prismaClient as any).playerPunishment.findMany;
    const originalUsernameToUUID = MojangAPI.usernameToUUID;

    (prismaClient as any).player.byDiscordSnowflake = async () => null;
    (prismaClient as any).playerPunishment.findMany = async () => [];
    (MojangAPI as any).usernameToUUID = async (name: string) => mockUUID(name);
    (game as any).addPlayerByDiscordId = async (id: string, ign: string) => {
      const player = {
        discordSnowflake: id,
        ignUsed: ign,
        primaryMinecraftAccount: mockUUID(ign),
      };
      game.teams.UNDECIDED.push(player as any);
      return { error: false, playerInstance: player };
    };

    try {
      for (const status of ["starting", "started", "finished"] as const) {
        game.reset();
        game.announced = true;
        game.teamsDecidedBy = "RANDOMISED";
        game.tryBeginGameStart();
        if (status !== "starting") game.completeGameStart();
        if (status === "finished") game.isFinished = true;

        const guild = new FakeGuild() as any;
        const userId = `late-${status}`;
        guild.addMember(new FakeGuildMember(userId));
        const interaction = createChatInputInteraction(userId, {
          guild,
          channelId: cfg.channels.registration,
          strings: { ingamename: "LatePlayer" },
        });
        await cmd.execute(interaction);

        const reply = interaction.replies.find(
          (entry) => entry.type === "editReply"
        );
        assert(
          /successfully registered/i.test(String(reply?.payload?.content)),
          `Registration succeeds while game is ${status}`
        );
        assert(
          game.teams.UNDECIDED.length === 1 &&
            game.teams.RED.length === 0 &&
            game.teams.BLUE.length === 0,
          `Registration while ${status} leaves player unassigned`
        );
      }
    } finally {
      (game as any).addPlayerByDiscordId = originalAddPlayer;
      (prismaClient as any).player.byDiscordSnowflake = originalByDiscord;
      (prismaClient as any).playerPunishment.findMany = originalFindMany;
      (MojangAPI as any).usernameToUUID = originalUsernameToUUID;
      game.reset();
    }
  }
);

registrationTest(
  "Register nudges when IGN provided but already known",
  async () => {
    const teamCmd = new TeamCommand();
    const cmd = new RegisterCommand(teamCmd);
    const game = CurrentGameManager.getCurrentGame();
    game.reset();
    game.announced = true;
    const cfg = ConfigManager.getConfig();
    const guild = new FakeGuild() as any;
    const member = new FakeGuildMember("U11") as any;
    guild.addMember(member);

    (MojangAPI as any).usernameToUUID = async (name: string) => mockUUID(name);
    (prismaClient as any).player.byDiscordSnowflake = async () => ({
      id: "db-U11",
      discordSnowflake: "U11",
      minecraftAccounts: ["KnownIgn"],
      latestIGN: "KnownIgn",
      primaryMinecraftAccount: mockUUID("KnownIgn"),
    });
    (prismaClient as any).playerPunishment = {
      findMany: async () => [],
      updateMany: async () => ({ count: 0 }),
      findFirst: async () => null,
      update: async () => {},
    };

    const i = createChatInputInteraction("U11", {
      guild,
      channelId: cfg.channels.registration,
      strings: { ingamename: "KnownIgn" },
    });
    await cmd.execute(i);
    const edit = i.replies.find((r) => r.type === "editReply");
    assert(
      !!edit &&
        /don't need to type your IGN/i.test(String(edit.payload?.content)),
      "Includes IGN nudge when already known"
    );
  }
);

registrationTest(
  "Register syncs the verified IGN unless the player opts out or Discord blocks it",
  async () => {
    const game = CurrentGameManager.getCurrentGame();
    const originalAdd = game.addPlayerByDiscordId;
    const originalLookup = (prismaClient as any).player.byDiscordSnowflake;
    const originalProfile = (prismaClient as any).profile;
    const originalPunishment = (prismaClient as any).playerPunishment.findFirst;
    const originalExpiry = PrismaUtils.updatePunishmentsForExpiry;
    const originalMojangLookup = MojangAPI.usernameToUUID;
    const cfg = ConfigManager.getConfig();

    try {
      (MojangAPI as any).usernameToUUID = async () => mockUUID("Requested");
      (PrismaUtils as any).updatePunishmentsForExpiry = async () => {};
      (prismaClient as any).playerPunishment.findFirst = async () => null;

      for (const scenario of [
        {
          name: "normal",
          optOut: false,
          organiser: false,
          blocked: false,
          rosterError: false,
        },
        {
          name: "opt-out",
          optOut: true,
          organiser: false,
          blocked: false,
          rosterError: false,
        },
        {
          name: "legacy-profile",
          optOut: false,
          organiser: false,
          blocked: false,
          rosterError: false,
        },
        {
          name: "explicit-on",
          optOut: false,
          organiser: false,
          blocked: false,
          rosterError: false,
        },
        {
          name: "organiser",
          optOut: false,
          organiser: true,
          blocked: false,
          rosterError: false,
        },
        {
          name: "unmanageable",
          optOut: false,
          organiser: false,
          blocked: true,
          rosterError: false,
        },
        {
          name: "api-failure",
          optOut: false,
          organiser: false,
          blocked: false,
          rosterError: false,
        },
        {
          name: "roster-failure",
          optOut: false,
          organiser: false,
          blocked: false,
          rosterError: true,
        },
      ]) {
        game.reset();
        game.announced = true;
        const guild = new FakeGuild() as any;
        const userId = `target-${scenario.name}`;
        const requesterId = scenario.organiser
          ? `organiser-${scenario.name}`
          : userId;
        const target = guild.addMember(new FakeGuildMember(userId));
        target.nickname = "OldNick";
        target.manageable = !scenario.blocked;
        if (scenario.blocked) {
          await target.roles.add(cfg.roles.organiserRole);
          target.setNickname = async () => {
            throw new Error(
              "Unmanageable member must not receive a nickname update"
            );
          };
        }
        if (scenario.name === "api-failure") {
          target.setNickname = async () => {
            throw new Error("Missing Permissions");
          };
        }
        if (scenario.organiser) {
          const organiser = guild.addMember(new FakeGuildMember(requesterId));
          await organiser.roles.add(cfg.roles.organiserRole);
        }

        const player = {
          id: `db-${userId}`,
          discordSnowflake: userId,
          latestIGN: "VerifiedIGN",
          primaryMinecraftAccount: mockUUID("Requested"),
          minecraftAccounts: ["Requested"],
        };
        (prismaClient as any).profile = {
          findUnique: async ({ where }: any) =>
            where.playerId !== player.id
              ? null
              : scenario.optOut
                ? { autoNickname: false }
                : scenario.name === "legacy-profile"
                  ? {}
                  : scenario.name === "explicit-on"
                    ? { autoNickname: true }
                    : null,
        };
        let registered = scenario.optOut;
        (prismaClient as any).player.byDiscordSnowflake = async (id: string) =>
          registered && id === userId ? player : null;
        (game as any).addPlayerByDiscordId = async () => {
          if (scenario.rosterError) return { error: "Roster was not updated" };
          registered = true;
          return {
            error: false,
            playerInstance: {
              discordSnowflake: userId,
              ignUsed: "VerifiedIGN",
            },
          };
        };

        const interaction = createChatInputInteraction(requesterId, {
          guild,
          channelId: cfg.channels.registration,
          strings: { ingamename: "Requested" },
          users: scenario.organiser
            ? { discorduser: { id: userId, username: "Target" } as any }
            : {},
        });
        await new RegisterCommand(new TeamCommand()).execute(interaction);

        const reply = interaction.replies.find(
          (item) => item.type === "editReply"
        );
        const success = !scenario.rosterError;
        assert(
          Boolean(reply) &&
            success ===
              /successfully registered/i.test(String(reply?.payload?.content)),
          `${scenario.name}: roster result remains accurate`
        );
        assert(
          target.nickname ===
            (scenario.optOut ||
            scenario.blocked ||
            scenario.rosterError ||
            scenario.name === "api-failure"
              ? "OldNick"
              : "VerifiedIGN"),
          `${scenario.name}: automatic nickname obeys preference and permissions`
        );
        assert(
          /nickname could not be updated/i.test(
            String(reply?.payload?.content)
          ) ===
            (scenario.name === "api-failure"),
          `${scenario.name}: only unexpected nickname failures produce a warning`
        );
      }
    } finally {
      (game as any).addPlayerByDiscordId = originalAdd;
      (prismaClient as any).player.byDiscordSnowflake = originalLookup;
      (prismaClient as any).profile = originalProfile;
      (prismaClient as any).playerPunishment.findFirst = originalPunishment;
      (PrismaUtils as any).updatePunishmentsForExpiry = originalExpiry;
      (MojangAPI as any).usernameToUUID = originalMojangLookup;
      game.reset();
    }
  }
);
