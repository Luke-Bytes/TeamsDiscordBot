import { test } from "../framework/test";
import { assert } from "../framework/assert";
import {
  createChatInputInteraction,
  createButtonInteraction,
  createControlInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import { ConfigManager } from "../../src/ConfigManager";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import RegisterCommand from "../../src/commands/RegisterCommand";
import RegisteredCommand from "../../src/commands/RegisteredCommand";
import CaptainCommand from "../../src/commands/CaptainCommand";
import TeamCommand from "../../src/commands/TeamCommand";
import GameCommand from "../../src/commands/GameCommand";
import ClassbanCommand from "../../src/commands/ClassbanCommand";
import MVPCommand from "../../src/commands/MVPCommand";
import WinnerCommand from "../../src/commands/WinnerCommand";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import { Channels } from "../../src/Channels";
import { prismaClient } from "../../src/database/prismaClient";
import { MojangAPI } from "../../src/api/MojangAPI";
import { GuildMemberRoleManager } from "discord.js";
import { withImmediateTimers } from "../framework/timers";
import { SeasonService } from "../../src/database/SeasonService";
import { PrismaUtils } from "../../src/util/PrismaUtils";

// Helper to set prototype so instanceof GuildMemberRoleManager passes
function makeRoleManagerLike(obj: any) {
  try {
    Object.setPrototypeOf(obj, (GuildMemberRoleManager as any).prototype);
  } catch {} // eslint-disable-line no-empty
}

test("Friendly War journey: registration, captains, teams, panel start, class bans, end, MVP, winner, panel finalisation and stale controls", () =>
  withImmediateTimers(async () => {
    const config = ConfigManager.getConfig();
    const organiserRole = config.roles.organiserRole || "organiser";
    const captainRole = config.roles.captainRole || "captain";
    const blueRole = config.roles.blueTeamRole || "blue";
    const redRole = config.roles.redTeamRole || "red";

    // Fake guild and members
    const guild = new FakeGuild() as any;
    const organiser = new FakeGuildMember("org");
    await organiser.roles.add(organiserRole);
    makeRoleManagerLike(organiser.roles);
    guild.addMember(organiser);

    const players: FakeGuildMember[] = [];
    const playerNames: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const id = `p${i}`;
      const ign = `Player${i}`;
      const member = new FakeGuildMember(id);
      guild.addMember(member);
      players.push(member);
      playerNames.push(ign);
    }

    // Match cleanup must observe a resolvable captain role projection.
    guild.roles.cache = new Map([
      [
        captainRole,
        {
          id: captainRole,
          get members() {
            return new Map(
              players
                .filter((member) => member.roles.cache.has(captainRole))
                .map((member) => [member.id, member])
            );
          },
        },
      ],
    ]);
    for (const member of players) {
      const remove = member.roles.remove;
      member.roles.remove = async (role: any) =>
        remove(typeof role === "string" ? role : role.id);
    }

    // Stubs and captures
    const sent: any[] = [];
    const origSend = DiscordUtil.sendMessage;
    const origGetMember = DiscordUtil.getGuildMember;
    const origClean = (DiscordUtil as any).cleanUpAllChannelMessages;
    const origMoveToVC = (DiscordUtil as any).moveToVC;
    const origAssignRole = (DiscordUtil as any).assignRole;
    const origBatchRem = (DiscordUtil as any).batchRemoveRoleFromMembers;
    const origBatchMove = (DiscordUtil as any).batchMoveMembersToChannel;
    const origGameFeed = (Channels as any).gameFeed;
    const origUsernameToUUID = (MojangAPI as any).usernameToUUID;
    const origUuidToUsername = (MojangAPI as any).uuidToUsername;
    const origFindFirst = (prismaClient as any).player.findFirst;
    const origFindRaw = (prismaClient as any).player.findRaw;
    const origFindUnique = (prismaClient as any).player.findUnique;
    const origByDiscord = (prismaClient as any).player.byDiscordSnowflake;
    const origCreate = (prismaClient as any).player.create;
    const origUpdate = (prismaClient as any).player.update;
    const origTransaction = prismaClient.$transaction;
    const origSaveGame = (prismaClient as any).game.saveGameFromInstance;
    const origMarkCleanup = (prismaClient as any).game.updateMany;
    const origAfterGameSaved = SeasonService.afterGameSaved;
    const origDisplayName = PrismaUtils.getDisplayNameWithTitle;
    const origProfileLookup = prismaClient.profile.findUnique;
    const origExit = process.exit;

    try {
      DiscordUtil.getGuildMember = (interaction) => interaction.member as any;
      (DiscordUtil as any).sendMessage = async (_ch: any, content: any) => {
        sent.push(content);
      };
      (DiscordUtil as any).cleanUpAllChannelMessages = async () => {};
      (DiscordUtil as any).moveToVC = async () => {};
      (DiscordUtil as any).assignRole = async () => {};
      (DiscordUtil as any).batchRemoveRoleFromMembers = async () => {};
      (DiscordUtil as any).batchMoveMembersToChannel = async () => {};
      PrismaUtils.getDisplayNameWithTitle = async (
        _playerId: string,
        fallback: string
      ) => fallback;

      // Fake gameFeed channel to absorb sends
      (Channels as any).gameFeed = {
        id: config.channels.gameFeed,
        guild,
        send: async (_: any) => {},
      } as any;

      (prismaClient.profile as any).findUnique = async () => null;

      // Minimal prisma + Mojang stubs for registration and player lookup
      const nameToUUID = new Map<string, string>();
      const idToPlayer = new Map<string, any>();
      (MojangAPI as any).usernameToUUID = async (name: string) => {
        const uuid = Buffer.from(name)
          .toString("hex")
          .padEnd(32, "0")
          .slice(0, 32);
        nameToUUID.set(name, uuid);
        return uuid;
      };
      (MojangAPI as any).uuidToUsername = async (uuid: string) => {
        for (const [name, id] of nameToUUID) if (id === uuid) return name;
        return null;
      };
      (prismaClient as any).player.findFirst = async ({ where }: any) => {
        const ident =
          where?.OR?.[0]?.discordSnowflake || where?.OR?.[1]?.latestIGN?.equals;
        for (const p of Array.from(idToPlayer.values())) {
          if (
            p.discordSnowflake === ident ||
            p.latestIGN?.toLowerCase() === String(ident).toLowerCase()
          )
            return p;
        }
        return null;
      };
      (prismaClient as any).player.findRaw = async ({ filter }: any) => {
        const regex = new RegExp(
          filter.$or[0].primaryMinecraftAccount.$regex,
          "i"
        );
        return [...idToPlayer.values()].filter(
          (p) =>
            p.id !== filter._id?.$ne &&
            [p.primaryMinecraftAccount, ...p.minecraftAccounts].some((name) =>
              regex.test(name ?? "")
            )
        );
      };
      (prismaClient as any).player.findUnique = async ({ where }: any) => {
        if (where.discordSnowflake)
          return idToPlayer.get(where.discordSnowflake) || null;
        if (where.id)
          return (
            Array.from(idToPlayer.values()).find(
              (p: any) => p.id === where.id
            ) || null
          );
        return null;
      };
      (prismaClient as any).player.byDiscordSnowflake = async (id: string) =>
        idToPlayer.get(id) || null;
      (prismaClient as any).player.create = async ({ data }: any) => {
        const record = {
          id: `db-${data.discordSnowflake}`,
          discordSnowflake: data.discordSnowflake,
          minecraftAccounts: [],
          latestIGN: data.latestIGN ?? null,
          primaryMinecraftAccount: null,
        };
        idToPlayer.set(record.discordSnowflake, record);
        return record;
      };
      (prismaClient as any).player.update = async ({ where, data }: any) => {
        const rec =
          idToPlayer.get(where.id) ||
          Array.from(idToPlayer.values()).find((p: any) => p.id === where.id);
        if (rec) Object.assign(rec, data);
        return rec;
      };
      (prismaClient as any).$transaction = async (work: any) =>
        work({
          player: {
            findRaw: (args: any) => prismaClient.player.findRaw(args),
            findUnique: (args: any) => prismaClient.player.findUnique(args),
            update: (args: any) => prismaClient.player.update(args),
          },
          eventSignup: { findMany: async () => [] },
          standaloneEvent: { findMany: async () => [] },
        });
      (prismaClient as any).playerPunishment = {
        findFirst: async () => null,
        findMany: async () => [],
        updateMany: async () => ({ count: 0 }),
        update: async () => {},
      };
      (prismaClient as any).season = {
        findFirst: async () => ({ id: "season1", number: 1, isActive: true }),
        findUnique: async () => ({ id: "season1", number: 1 }),
      };
      (prismaClient as any).playerStats = {
        findUnique: async () => ({
          seasonId: "season1",
          wins: 0,
          losses: 0,
          elo: 1000,
          winStreak: 0,
          loseStreak: 0,
          biggestWinStreak: 0,
          biggestLosingStreak: 0,
        }),
        create: async ({ data }: any) => ({ ...data }),
        update: async ({ where, data }: any) => ({ where, ...data }),
        findMany: async () => [],
        groupBy: async () => [],
      };

      // Exercise the real registration path against the in-memory Prisma delegates.
      const game = CurrentGameManager.getCurrentGame();
      game.reset();
      (game as any).announced = true;
      game.settings.map = "DUELSTAL" as any;
      game.organiser = "TestOrganiser";
      game.host = "TestHost";
      (game as any).isDoubleElo = false;

      // Step 2: Register 10 unique players
      const register = new RegisterCommand(new TeamCommand());
      for (let i = 0; i < players.length; i++) {
        const user = players[i];
        const ign = playerNames[i];
        const interaction = createChatInputInteraction(user.id, {
          guild,
          channelId: config.channels.registration,
          strings: { ingamename: ign },
        });
        await register.execute(interaction);
      }
      assert(
        game.getPlayers().length === 10,
        "10 players should be registered"
      );

      // Step 4: Organiser sets two players to captain (BLUE and RED)
      const captainCmd = new CaptainCommand(new TeamCommand());
      const cap1 = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser as any,
        strings: { user: playerNames[0], team: "blue" },
      });
      await captainCmd.execute(cap1);
      const cap2 = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser as any,
        strings: { user: playerNames[1], team: "red" },
      });
      await captainCmd.execute(cap2);
      assert(
        !!game.getCaptainOfTeam("BLUE") && !!game.getCaptainOfTeam("RED"),
        "Both teams have captains"
      );

      // Step 5: Organiser generates random teams and accepts via button
      const teamCmd = new TeamCommand();
      const gen = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser as any,
        strings: { method: "random" },
        subcommand: "generate",
      });
      await teamCmd.execute(gen);
      assert(teamCmd.isTeamPickingSessionActive(), "Team preview generated");
      const accept = createButtonInteraction(
        "random-team-accept",
        "",
        organiser.id,
        guild
      );
      await teamCmd.handleButtonPress({
        ...accept,
        update: async () => {},
        followUp: async () => {},
      } as any);
      assert(
        game.hasFinalizedPlayableTeams(),
        "Team acceptance commits the selection method"
      );
      assert(
        game.teams.RED.length === 5 && game.teams.BLUE.length === 5,
        "All ten players are assigned"
      );

      // Follow the registered command into the real private panel, then start
      // using its emitted control rather than a synthetic slash mutation.
      const registered = new RegisteredCommand();
      const status = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser,
        channelId: config.channels.gameFeed,
      });
      await registered.execute(status);
      const findButton = (payload: any, label: string): string => {
        assert(payload.components.length <= 5, "Discord action row limit");
        const controls = payload.components.flatMap((row: any) => {
          const data = row.toJSON();
          assert(data.components.length <= 5, "Discord component limit");
          return data.components;
        });
        const button = controls.find((c: any) => c.label === label);
        assert(button?.custom_id, `Expected ${label} control`);
        assert(button.custom_id.length <= 100, "Discord custom ID limit");
        return button.custom_id;
      };
      const panelId = findButton(
        status.replies[0].payload,
        "Game Status & Actions"
      );
      const control = (id: string) =>
        createControlInteraction("button", id, organiser.id, {
          guild,
          member: organiser,
          channelId: config.channels.gameFeed,
        });
      const openPanel = async () => {
        const i = control(panelId);
        await registered.handleButtonPress(i);
        return i.replies.at(-1)?.payload;
      };
      const gameCmd = new GameCommand();
      const ready = await openPanel();
      assert(
        ready.embeds[0].toJSON().title.includes("Teams ready"),
        "Panel sees slash-generated teams"
      );
      const startId = findButton(ready, "Start Game");
      await gameCmd.handleButtonPress(control(startId));
      assert(
        game.getGameStartStatus() === "started",
        "Panel starts the authoritative game"
      );
      const running = await openPanel();
      assert(
        running.embeds[0].toJSON().title.includes("Game in progress"),
        "Panel refresh reflects start"
      );

      // Captains and team roles are assigned by CaptainCommand already
      const blueCaptain = game.getCaptainOfTeam("BLUE")!;
      const redCaptain = game.getCaptainOfTeam("RED")!;

      // Step 7: Two captains ban a class each
      const classCmd = new ClassbanCommand();
      const redChan = {
        id: config.channels.redTeamChat,
        send: async (_: any) => {},
      };
      const blueChan = {
        id: config.channels.blueTeamChat,
        send: async (_: any) => {},
      };
      const ban1 = createChatInputInteraction(redCaptain.discordSnowflake, {
        guild,
        channelId: config.channels.redTeamChat,
        channel: redChan as any,
        strings: { class: "scout" },
        member: (await guild.members.fetch(redCaptain.discordSnowflake)) as any,
        subcommand: "ban",
      });
      await classCmd.execute(ban1);
      const ban2 = createChatInputInteraction(blueCaptain.discordSnowflake, {
        guild,
        channelId: config.channels.blueTeamChat,
        channel: blueChan as any,
        strings: { class: "transporter" },
        member: (await guild.members.fetch(
          blueCaptain.discordSnowflake
        )) as any,
        subcommand: "ban",
      });
      await classCmd.execute(ban2);

      // Step 8: Organiser ends game
      const end = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser as any,
        subcommand: "end",
      });
      await gameCmd.execute(end);
      assert(
        CurrentGameManager.getCurrentGame().isFinished === true,
        "Game should be marked finished"
      );

      // Step 9: Captains vote MVPs for teammates on their own channels
      const mvpCmd = new MVPCommand();
      const ensureTeammate = (team: "RED" | "BLUE") => {
        const teamArr = game.getPlayersOfTeam(team);
        let target = teamArr.find((p) => !p.captain);
        if (!target) {
          const otherTeam = team === "RED" ? "BLUE" : "RED";
          const otherArr = game.getPlayersOfTeam(otherTeam);
          const undecided = game.getPlayersOfTeam("UNDECIDED");
          if (undecided.length > 0) {
            const moved = undecided.shift()!;
            game.teams[team].push(moved as any);
            target = moved as any;
          } else if (otherArr.find((p) => !p.captain)) {
            const moved = otherArr.find((p) => !p.captain)!;
            game.teams[otherTeam] = otherArr.filter((p) => p !== moved) as any;
            game.teams[team].push(moved as any);
            target = moved as any;
          }
        }
        return target!;
      };
      const blueVoteTarget = ensureTeammate("BLUE");
      const redVoteTarget = ensureTeammate("RED");

      const mvp1 = createChatInputInteraction(blueCaptain.discordSnowflake, {
        guild,
        channelId: config.channels.blueTeamChat,
        strings: { player: blueVoteTarget.ignUsed ?? null },
        subcommand: "vote",
      });
      await mvpCmd.execute(mvp1);
      const mvp2 = createChatInputInteraction(redCaptain.discordSnowflake, {
        guild,
        channelId: config.channels.redTeamChat,
        strings: { player: redVoteTarget.ignUsed ?? null },
        subcommand: "vote",
      });
      await mvpCmd.execute(mvp2);
      assert(
        game.hasVotedMvp(blueCaptain.discordSnowflake),
        "Blue MVP vote recorded"
      );
      assert(
        game.hasVotedMvp(redCaptain.discordSnowflake),
        "Red MVP vote recorded"
      );

      // Step 10: Organiser sets winner BLUE
      const winnerCmd = new WinnerCommand();
      const win = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser as any,
        strings: { team: "BLUE" },
        subcommand: "set",
      });
      await winnerCmd.execute(win);
      await winnerCmd.handleButtonPress({
        customId: "winner_confirm_yes",
        guild,
        guildId: guild.id,
        channelId: win.channelId,
        message: { id: "msg-1" },
        user: { id: organiser.id },
        update: async (_payload: any) => {},
        reply: async (_payload: any) => {},
      } as any);
      assert(game.gameWinner === "BLUE", "Winner should be BLUE");

      // Step 11: Organiser shuts the game down
      process.exit = ((code?: number) => {
        console.log("Intercepted exit", code);
      }) as any;
      let saves = 0;
      let cleanupCheckpoints = 0;
      (prismaClient as any).game.saveGameFromInstance = async (
        saved: typeof game
      ) => {
        assert(
          saved.gameWinner === "BLUE",
          "Persistence sees confirmed winner"
        );
        assert(
          saved.getPlayers().length === 10,
          "Persistence sees complete roster"
        );
        saves++;
      };
      (prismaClient as any).game.updateMany = async () => {
        cleanupCheckpoints++;
        return { count: 1 };
      };
      SeasonService.afterGameSaved = async () => {};
      const review = control(
        findButton(await openPanel(), "Review Finalisation")
      );
      await gameCmd.handleButtonPress(review);
      assert(saves === 0, "Opening finalisation does not persist");
      const confirm = findButton(
        review.replies.at(-1)?.payload,
        "Confirm Save & Cleanup"
      );
      await gameCmd.handleButtonPress(control(confirm));
      assert(
        saves === 1 && cleanupCheckpoints === 1,
        "Result saved and cleanup checkpointed once"
      );
      assert(!game.announced, "Successful cleanup retires the match");
      game.announced = true; // Representative replacement announcement boundary.
      const stale = await openPanel();
      assert(
        stale.content.includes("no longer active"),
        "Previous panel cannot adopt replacement"
      );
      await gameCmd.handleButtonPress(control(confirm));
      assert(saves === 1, "Replayed confirmation cannot persist replacement");
      game.reset();
    } finally {
      process.exit = origExit;
      (DiscordUtil as any).sendMessage = origSend;
      DiscordUtil.getGuildMember = origGetMember;
      (DiscordUtil as any).cleanUpAllChannelMessages = origClean;
      (DiscordUtil as any).moveToVC = origMoveToVC;
      (DiscordUtil as any).assignRole = origAssignRole;
      (DiscordUtil as any).batchRemoveRoleFromMembers = origBatchRem;
      (DiscordUtil as any).batchMoveMembersToChannel = origBatchMove;
      (Channels as any).gameFeed = origGameFeed;
      (MojangAPI as any).usernameToUUID = origUsernameToUUID;
      (MojangAPI as any).uuidToUsername = origUuidToUsername;
      (prismaClient as any).player.findFirst = origFindFirst;
      (prismaClient as any).player.findRaw = origFindRaw;
      (prismaClient as any).player.findUnique = origFindUnique;
      (prismaClient as any).player.byDiscordSnowflake = origByDiscord;
      (prismaClient as any).player.create = origCreate;
      (prismaClient as any).player.update = origUpdate;
      prismaClient.$transaction = origTransaction;
      (prismaClient as any).game.saveGameFromInstance = origSaveGame;
      (prismaClient as any).game.updateMany = origMarkCleanup;
      SeasonService.afterGameSaved = origAfterGameSaved;
      PrismaUtils.getDisplayNameWithTitle = origDisplayName;
      prismaClient.profile.findUnique = origProfileLookup;
    }
  }));
