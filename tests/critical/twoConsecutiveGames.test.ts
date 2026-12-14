import { test } from "../framework/test";
import { assert } from "../framework/assert";
import {
  createButtonInteraction,
  createChatInputInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import { ConfigManager } from "../../src/ConfigManager";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import RegisterCommand from "../../src/commands/RegisterCommand";
import CaptainCommand from "../../src/commands/CaptainCommand";
import TeamCommand from "../../src/commands/TeamCommand";
import GameCommand from "../../src/commands/GameCommand";
import ClassbanCommand from "../../src/commands/ClassbanCommand";
import WinnerCommand from "../../src/commands/WinnerCommand";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import { Channels } from "../../src/Channels";
import { prismaClient } from "../../src/database/prismaClient";
import { MojangAPI } from "../../src/api/MojangAPI";
import { GuildMemberRoleManager } from "discord.js";
import { Scheduler } from "../../src/util/SchedulerUtil";
import RestartCommand from "../../src/commands/RestartCommand";
import CaptainPlanDMManager from "../../src/logic/CaptainPlanDMManager";
import AnnouncementCommand from "../../src/commands/AnnouncementCommand";
import { GameChannelPreflight } from "../../src/util/GameChannelPreflight";
import MVPCommand from "../../src/commands/MVPCommand";
import { withImmediateTimers } from "../framework/timers";
import { PrismaUtils } from "../../src/util/PrismaUtils";
import { SeasonService } from "../../src/database/SeasonService";
import FixGameCommand from "../../src/commands/FixGameCommand";
import { DraftTeamPickingSession } from "../../src/logic/teams/DraftTeamPickingSession";

function makeRoleManagerLike(obj: any) {
  try {
    Object.setPrototypeOf(obj, (GuildMemberRoleManager as any).prototype);
  } catch {
    // ignore
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

const fastTest = (name: string, fn: () => Promise<void> | void): void =>
  test(name, () => withImmediateTimers(fn));

function stubPrismaAndMojang() {
  const nameToUUID = new Map<string, string>();
  const idToPlayer = new Map<string, any>();
  const originals = {
    usernameToUUID: MojangAPI.usernameToUUID,
    uuidToUsername: MojangAPI.uuidToUsername,
    findFirst: prismaClient.player.findFirst,
    findRaw: prismaClient.player.findRaw,
    byDiscordSnowflake: prismaClient.player.byDiscordSnowflake,
    create: prismaClient.player.create,
    update: prismaClient.player.update,
    transaction: prismaClient.$transaction,
    playerPunishment: prismaClient.playerPunishment,
    season: prismaClient.season,
    playerStats: prismaClient.playerStats,
    save: prismaClient.game.saveGameFromInstance,
    mark: prismaClient.game.updateMany,
  };

  (MojangAPI as any).usernameToUUID = async (name: string) => {
    const uuid = Buffer.from(name).toString("hex").padEnd(32, "0").slice(0, 32);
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
      ) {
        return p;
      }
    }
    return null;
  };
  (prismaClient as any).player.findRaw = async ({ filter }: any) => {
    const regex = new RegExp(filter.$or[0].primaryMinecraftAccount.$regex, "i");
    return [...idToPlayer.values()].filter(
      (p) =>
        p.id !== filter._id?.$ne &&
        [p.primaryMinecraftAccount, ...p.minecraftAccounts].some((name) =>
          regex.test(name ?? "")
        )
    );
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
        findUnique: async ({ where }: any) =>
          [...idToPlayer.values()].find((row) => row.id === where.id) ?? null,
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

  (prismaClient as any).game = (prismaClient as any).game || {};
  const saved: {
    id: string;
    winner: string;
    method: string;
    count: number;
    mvps: string[];
  }[] = [];
  (prismaClient as any).game.saveGameFromInstance = async (
    game: ReturnType<typeof CurrentGameManager.getCurrentGame>
  ) => {
    saved.push({
      id: game.gameId!,
      winner: game.gameWinner!,
      method: game.teamsDecidedBy!,
      count: game.getPlayers().length,
      mvps: [game.MVPPlayerRed!, game.MVPPlayerBlue!],
    });
  };
  (prismaClient as any).game.updateMany = async () => ({ count: 1 });

  const restore = () => {
    MojangAPI.usernameToUUID = originals.usernameToUUID;
    MojangAPI.uuidToUsername = originals.uuidToUsername;
    prismaClient.player.findFirst = originals.findFirst;
    prismaClient.player.findRaw = originals.findRaw;
    prismaClient.player.byDiscordSnowflake = originals.byDiscordSnowflake;
    prismaClient.player.create = originals.create;
    prismaClient.player.update = originals.update;
    prismaClient.$transaction = originals.transaction;
    (prismaClient as any).playerPunishment = originals.playerPunishment;
    (prismaClient as any).season = originals.season;
    (prismaClient as any).playerStats = originals.playerStats;
    prismaClient.game.saveGameFromInstance = originals.save;
    prismaClient.game.updateMany = originals.mark;
  };
  return { saved, restore };
}

async function runOneGame(params: {
  gameNumber: number;
  announcementCmd: AnnouncementCommand;
  guild: any;
  organiser: FakeGuildMember;
  players: FakeGuildMember[];
  playerNames: string[];
  pollMaps: string;
  bannedClasses: string;
  classBan: { redCaptainBan: string; blueCaptainBan: string };
}) {
  const {
    guild,
    organiser,
    players,
    playerNames,
    pollMaps,
    bannedClasses,
    classBan,
  } = params;

  const config = ConfigManager.getConfig();

  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  game.organiser = `TestOrganiser-${params.gameNumber}`;
  game.host = `TestHost-${params.gameNumber}`;

  // Announcements are required for the real flow. Confirming will also kick off map polling.
  const announcementCmd = params.announcementCmd;
  const announceInteraction: any = createChatInputInteraction(organiser.id, {
    guild,
    member: organiser as any,
    subcommand: "start",
    strings: {
      // Keep within 10 minutes so MapVoteManager finalizes without a long timer.
      when: new Date(Date.now() + 2 * 60 * 1000).toISOString(),
      modifiers: "no",
      banned_classes: bannedClasses,
      map: `poll ${pollMaps}`,
      organiser: game.organiser,
      host: game.host,
      doubleelo: "no",
    },
  });

  // AnnouncementCommand expects editReply to return a message-like object.
  announceInteraction.editReply = async (_payload: any) => ({
    edit: async (_next: any) => {},
    delete: async () => {},
    embeds: [],
  });
  announceInteraction.deferReply = async () => {
    announceInteraction.deferred = true;
    return {};
  };

  await announcementCmd.execute(announceInteraction);

  const confirmInteraction: any = {
    customId: "announcement-confirm-noping",
    message: game.announcementPreviewMessage,
    guild,
    user: { id: organiser.id },
    deferReply: async () => {},
    editReply: async () => {},
  };
  // This lifecycle fixture stubs Discord channel delivery; detailed channel
  // permission checks have their own isolated pre-flight tests.
  const originalPreflight = GameChannelPreflight.run;
  GameChannelPreflight.run = async () => ({
    checked: 10,
    ok: true,
    issues: [],
  });
  try {
    await announcementCmd.handleButtonPress(confirmInteraction);
  } finally {
    GameChannelPreflight.run = originalPreflight;
  }

  assert(game.announced === true, "announcement should be confirmed");
  assert(!!game.mapVoteManager, "map vote manager should be created");

  // Exercise real registration for both games, including returning players.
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
  assert(game.getPlayers().length === players.length, "players registered");

  const captainCmd = new CaptainCommand(new TeamCommand());
  await captainCmd.execute(
    createChatInputInteraction(organiser.id, {
      guild,
      member: organiser as any,
      strings: { user: playerNames[0], team: "blue" },
    })
  );
  await captainCmd.execute(
    createChatInputInteraction(organiser.id, {
      guild,
      member: organiser as any,
      strings: { user: playerNames[1], team: "red" },
    })
  );

  const teamCmd = new TeamCommand();
  const repaired = params.gameNumber === 1;
  const generate = createChatInputInteraction(organiser.id, {
    guild,
    member: organiser as any,
    strings: { method: repaired ? "snake" : "elo" },
    subcommand: "generate",
  });
  const generationReplies: unknown[] = [];
  generate.editReply = async (payload) => {
    generationReplies.push(payload);
    return {
      id: "team-preview",
      embeds: [],
      edit: async () => {},
      delete: async () => {},
    } as any;
  };
  await teamCmd.execute(generate);
  const session = teamCmd.teamPickingSession!;
  assert(
    !!session,
    "Team generation creates a real session: " +
      JSON.stringify([generationReplies, generate.replies])
  );
  if (repaired) {
    assert(session instanceof DraftTeamPickingSession, "Snake draft created");
    const draft = session as DraftTeamPickingSession;
    const expectedTurn = draft.turn!;
    draft.turn = expectedTurn === "RED" ? "BLUE" : "RED";
    const fix = new FixGameCommand(teamCmd);
    const repair = async (
      group: string,
      sub: string,
      strings: Record<string, string>,
      target?: string
    ) => {
      const preview: any = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser,
        subcommand: sub,
        strings: { reason: "Verified lifecycle incident", ...strings },
        users: target ? { player: { id: target } as any } : {},
      });
      preview.guildId = guild.id;
      preview.options.getSubcommandGroup = () => group;
      await fix.execute(preview);
      const payload = preview.replies[0]?.payload;
      assert(!!payload?.components?.length, "Repair preview created");
      const results: any[] = [];
      const button: any = {
        guild,
        guildId: guild.id,
        user: { id: organiser.id },
        customId: payload.components[0].components[0].data.custom_id,
        message: { id: "msg-1" },
        deferUpdate: async () => {
          button.deferred = true;
        },
        editReply: async (p: any) => {
          results.push(p);
        },
        reply: async (p: any) => {
          results.push(p);
        },
      };
      await fix.handleButtonPress(button);
      assert(
        results[0]?.content.startsWith("Applied:"),
        "Repair applied: " + results[0]?.content
      );
    };
    await repair("draft", "set-turn", { team: expectedTurn });
    await repair(
      "draft",
      "pick",
      {},
      draft.proposedTeams.UNDECIDED[0].discordSnowflake
    );
    for (
      let pick = 0;
      pick < players.length && !draft.finishedPicking;
      pick++
    ) {
      const target = draft.proposedTeams.UNDECIDED[0];
      assert(!!target, "Unfinished draft has an eligible player");
      const captain = game.getCaptainOfTeam(draft.turn!)!;
      await teamCmd.handleTeamPickingMessage({
        channel: Channels.teamPicking,
        author: { id: captain.discordSnowflake, bot: false },
        content: target.ignUsed!,
        mentions: { users: new Map() },
        delete: async () => {},
      } as any);
    }
    assert(draft.finishedPicking, "Normal picks complete repaired draft");
    await teamCmd.handleButtonPress({
      ...createButtonInteraction("draft-accept", "", organiser.id, guild),
      message: { id: draft.finalizeMessage!.id },
      followUp: async () => {},
    } as any);
    assert(
      game.teamsDecidedBy === "SNAKE_DRAFT",
      "Normal draft finalisation after repairs"
    );
  } else {
    await teamCmd.handleButtonPress({
      ...createButtonInteraction("random-team-accept", "", organiser.id, guild),
      message: { id: "team-preview" },
      update: async () => {},
      followUp: async () => {},
    } as any);
    assert(game.teamsDecidedBy === "ELO", "Normal second game team acceptance");
  }
  assert(game.hasFinalizedPlayableTeams(), "Teams actually finalized");
  assert(
    game.teams.RED.length === 5 &&
      game.teams.BLUE.length === 5 &&
      !game.teams.UNDECIDED.length,
    "All ten players assigned evenly"
  );

  const gameCmd = new GameCommand();
  const start: any = createChatInputInteraction(organiser.id, {
    guild,
    member: organiser as any,
    subcommand: "start",
  });
  const dmAttempts: string[] = [];
  if (repaired) {
    start.client = {
      users: {
        fetch: async (id: string) => ({
          send: async () => {
            dmAttempts.push(id);
            throw Error("Captain has disabled DMs");
          },
        }),
      },
    };
  }
  await gameCmd.execute(start);
  if (repaired) {
    assert(dmAttempts.length === 2, "Both captain DM deliveries attempted");
  }

  assert(game.getGameStartStatus() === "started", "Normal game start succeeds");
  const redCaptain = game.getCaptainOfTeam("RED")!;
  const blueCaptain = game.getCaptainOfTeam("BLUE")!;

  const classCmd = new ClassbanCommand();
  const redChan = {
    id: config.channels.redTeamChat,
    send: async (_: any) => {},
  };
  const blueChan = {
    id: config.channels.blueTeamChat,
    send: async (_: any) => {},
  };
  await classCmd.execute(
    createChatInputInteraction(redCaptain.discordSnowflake, {
      guild,
      channelId: config.channels.redTeamChat,
      channel: redChan as any,
      strings: { class: classBan.redCaptainBan },
      member: (await guild.members.fetch(redCaptain.discordSnowflake)) as any,
      subcommand: "ban",
    })
  );
  await classCmd.execute(
    createChatInputInteraction(blueCaptain.discordSnowflake, {
      guild,
      channelId: config.channels.blueTeamChat,
      channel: blueChan as any,
      strings: { class: classBan.blueCaptainBan },
      member: (await guild.members.fetch(blueCaptain.discordSnowflake)) as any,
      subcommand: "ban",
    })
  );

  await gameCmd.execute(
    createChatInputInteraction(organiser.id, {
      guild,
      member: organiser as any,
      subcommand: "end",
    })
  );
  assert(game.isFinished === true, "game finished");

  // MVP votes (exercise MVP logic twice as part of full game flow).
  const mvpCmd = new MVPCommand();
  const ensureTeammate = (teamKey: "RED" | "BLUE") => {
    const teamArr = game.getPlayersOfTeam(teamKey);
    const target = teamArr.find((p) => !p.captain);
    if (!target) {
      throw new Error("No non-captain teammate available to vote for");
    }
    return target;
  };
  const blueVoteTarget = ensureTeammate("BLUE");
  const redVoteTarget = ensureTeammate("RED");

  await mvpCmd.execute(
    createChatInputInteraction(blueCaptain.discordSnowflake, {
      guild,
      channelId: config.channels.blueTeamChat,
      strings: { player: blueVoteTarget.ignUsed ?? null },
      subcommand: "vote",
    })
  );
  await mvpCmd.execute(
    createChatInputInteraction(redCaptain.discordSnowflake, {
      guild,
      channelId: config.channels.redTeamChat,
      strings: { player: redVoteTarget.ignUsed ?? null },
      subcommand: "vote",
    })
  );

  const winnerCmd = new WinnerCommand();
  const winnerInteraction = createChatInputInteraction(organiser.id, {
    guild,
    member: organiser as any,
    strings: { team: "BLUE" },
    subcommand: "set",
  });
  await winnerCmd.execute(winnerInteraction);
  await winnerCmd.handleButtonPress({
    customId: "winner_confirm_yes",
    guild,
    guildId: guild.id,
    channelId: winnerInteraction.channelId,
    message: { id: "msg-1" },
    user: { id: organiser.id },
    update: async (_payload: any) => {},
    reply: async (_payload: any) => {},
  } as any);

  assert(game.gameWinner === "BLUE", "Normal winner confirmation succeeds");
  assert(
    game.mvpVotes.BLUE[blueVoteTarget.discordSnowflake] === 1,
    "Normal blue MVP vote recorded"
  );
  assert(
    game.mvpVotes.RED[redVoteTarget.discordSnowflake] === 1,
    "Normal red MVP vote recorded"
  );
  // Shutdown triggers cleanup + resets.
  await gameCmd.execute(
    createChatInputInteraction(organiser.id, {
      guild,
      member: organiser as any,
      subcommand: "shutdown",
    })
  );
}

fastTest(
  "Two consecutive games: repaired snake draft completes lifecycle, normal next game has no stale state",
  async () => {
    const config = ConfigManager.getConfig();
    const organiserRole = config.roles.organiserRole || "organiser";

    // Prevent real restarts from shutting down the test runner.
    const origRestart = RestartCommand.prototype.restartBot;
    RestartCommand.prototype.restartBot = () => {};

    const origSetTimeout = global.setTimeout;

    // Stub side effects: messages/VC/roles, feeds, DB, and Mojang.
    const sent: any[] = [];
    const origSend = DiscordUtil.sendMessage;
    const origGetMember = DiscordUtil.getGuildMember;
    DiscordUtil.getGuildMember = (interaction) => interaction.member as any;
    const origClean = (DiscordUtil as any).cleanUpAllChannelMessages;
    const origMoveToVC = (DiscordUtil as any).moveToVC;
    const origAssignRole = (DiscordUtil as any).assignRole;
    const origBatchRem = (DiscordUtil as any).batchRemoveRoleFromMembers;
    const origBatchMove = (DiscordUtil as any).batchMoveMembersToChannel;
    const origDisplayName = PrismaUtils.getDisplayNameWithTitle;
    const origAfterGameSaved = SeasonService.afterGameSaved;
    const origProfileLookup = prismaClient.profile.findUnique;
    (prismaClient.profile as any).findUnique = async () => null;

    const fallbackChannels: string[] = [];
    (DiscordUtil as any).sendMessage = async (ch: any, content: any) => {
      sent.push(content);
      if (typeof content === "string" && content.includes("**FAILED** to DM")) {
        fallbackChannels.push(ch);
        await origSend(ch, content);
      }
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
    SeasonService.afterGameSaved = async () => {};

    const makeSendableChannel = (id: string) => ({
      id,
      isSendable: () => true,
      isTextBased: () => true,
      send: async (_payload: any) => ({
        id: `msg-${Math.random()}`,
        delete: async () => {},
        edit: async () => {},
        fetch: async () => ({ poll: null }),
        embeds: [],
        poll: null,
      }),
      messages: {
        fetch: async () => null,
        edit: async () => {},
      },
    });

    const oldAnnouncements = Channels.announcements;
    const oldRegistration = Channels.registration;
    const oldFeed = Channels.gameFeed;
    const oldTeam = TeamCommand.instance;
    const oldDm = CaptainPlanDMManager.instance;
    (Channels as any).announcements = makeSendableChannel(
      config.channels.announcements
    );
    (Channels as any).registration = makeSendableChannel(
      config.channels.registration
    );
    (Channels as any).gameFeed = {
      id: config.channels.gameFeed,
      isSendable: () => true,
      send: async (_: any) => ({
        id: `msg-${Math.random()}`,
        delete: async () => {},
        edit: async () => {},
        embeds: [],
      }),
      messages: {
        fetch: async () => null,
        edit: async () => {},
      },
    } as any;

    const { saved, restore } = stubPrismaAndMojang();

    // Setup a fake guild with organiser + 10 players.
    const guild = new FakeGuild() as any;
    const oldPicking = Channels.teamPicking;
    const oldRedChat = Channels.redTeamChat;
    const oldBlueChat = Channels.blueTeamChat;
    Channels.redTeamChat = {
      send: async () => {
        throw Error("Fallback unavailable");
      },
    } as any;
    Channels.blueTeamChat = { send: async () => {} } as any;
    (Channels.gameFeed as any).guild = guild;
    Channels.teamPicking = {
      ...makeSendableChannel(config.channels.teamPickingChat),
      guild,
      messages: { fetch: async () => [] },
    } as any;
    const organiser = new FakeGuildMember("org");
    await organiser.roles.add(organiserRole);
    makeRoleManagerLike(organiser.roles);
    guild.addMember(organiser);

    const players: FakeGuildMember[] = [];
    const playerNames: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const id = `p${i}`;
      const ign = `G${i}`;
      const member = new FakeGuildMember(id);
      guild.addMember(member);
      players.push(member);
      playerNames.push(ign);
    }

    // Production cleanup fetches the role and enumerates its current members.
    // Supply that actual projection instead of silently skipping it in this fake.
    const captainRoleId = config.roles.captainRole;
    const captainRole = {
      id: captainRoleId,
      get members() {
        return new Map(
          players
            .filter((member) => member.roles.cache.has(captainRoleId))
            .map((member) => [member.id, member])
        );
      },
    };
    guild.roles.cache = new Map([[captainRoleId, captainRole]]);
    for (const member of players) {
      const remove = member.roles.remove;
      member.roles.remove = async (role: any) =>
        remove(typeof role === "string" ? role : role.id);
    }

    try {
      // Also create a captain plan DM session and ensure reset clears it.
      const dmManager = new CaptainPlanDMManager();
      await dmManager.startForCaptain({
        client: {
          users: {
            fetch: async () =>
              ({
                id: "cap-dm",
                bot: false,
                send: async () => ({ edit: async () => {} }),
              }) as any,
          },
        } as any,
        captainId: "cap-dm",
        team: "RED",
        teamList: "A\nB",
        members: [
          { id: "cap-dm", ign: "A" },
          { id: "p1", ign: "B" },
        ],
      });
      assert(
        dmManager.hasPendingSession("cap-dm"),
        "sanity: DM session should be pending before reset"
      );

      // Leak simulation: a scheduled task that would mutate the next game's map if not canceled.
      let leakedTaskFired = false;
      Scheduler.schedule(
        "mapVote",
        () => {
          leakedTaskFired = true;
          CurrentGameManager.getCurrentGame().settings.map =
            "AFTERMATH1V1" as any;
        },
        new Date(Date.now() + 150)
      );

      // Reuse the production-style persistent command across both games.
      const announcementCmd = new AnnouncementCommand();
      // Game 1
      await runOneGame({
        gameNumber: 1,
        announcementCmd,
        guild,
        organiser,
        players,
        playerNames,
        pollMaps: "DUELSTAL, ANDORRA1V1",
        bannedClasses: "acrobat",
        classBan: { redCaptainBan: "scout", blueCaptainBan: "transporter" },
      });

      assert(
        fallbackChannels.length === 2 &&
          fallbackChannels.includes("redTeamChat") &&
          fallbackChannels.includes("blueTeamChat"),
        "Fallback attempted in both team channels despite one failed delivery"
      );
      // The fake scheduler runs scheduled callbacks on the immediate queue.
      await sleep(250);
      assert(
        leakedTaskFired === false,
        "scheduled task should not fire after reset"
      );

      // Verify game state is reset between games.
      const afterFirst = CurrentGameManager.getCurrentGame();
      assert(
        afterFirst.getPlayers().length === 0,
        "players cleared after game 1"
      );
      assert(afterFirst.announced === false, "announced reset after game 1");
      assert(
        afterFirst.isFinished === undefined,
        "isFinished cleared after game 1"
      );
      assert(
        afterFirst.settings.organiserBannedClasses.length === 0,
        "banned classes cleared after game 1"
      );
      assert(
        afterFirst.settings.modifiers.length === 0,
        "modifiers cleared after game 1"
      );
      assert(
        dmManager.hasPendingSession("cap-dm") === false,
        "captain DM sessions cleared after reset"
      );

      // Game 2 (different announced map and bans) should behave like a fresh process.
      await runOneGame({
        gameNumber: 2,
        announcementCmd,
        guild,
        organiser,
        players,
        playerNames,
        pollMaps: "AFTERMATH1V1, ANDORRA1V1",
        bannedClasses: "berserker",
        classBan: { redCaptainBan: "acrobat", blueCaptainBan: "berserker" },
      });

      assert(
        saved.length === 2,
        "Each completed game invokes persistence once"
      );
      assert(saved[0].id !== saved[1].id, "Distinct durable match identities");
      assert(
        saved[0].method === "SNAKE_DRAFT" && saved[1].method === "ELO",
        "Actual selection methods persisted"
      );
      for (const match of saved) {
        assert(
          match.winner === "BLUE" &&
            match.count === 10 &&
            match.mvps.every(Boolean),
          "Persistence receives complete match result and MVPs"
        );
      }
      const afterSecond = CurrentGameManager.getCurrentGame();
      assert(
        afterSecond.getPlayers().length === 0,
        "players cleared after game 2"
      );
      assert(
        afterSecond.settings.map === undefined,
        "map cleared after game 2"
      );
    } finally {
      await CurrentGameManager.resetCurrentGame();
      // Cleanup patches
      restore();
      TeamCommand.instance = oldTeam;
      CaptainPlanDMManager.instance = oldDm;
      Channels.announcements = oldAnnouncements;
      Channels.registration = oldRegistration;
      Channels.gameFeed = oldFeed;
      RestartCommand.prototype.restartBot = origRestart;
      (global as any).setTimeout = origSetTimeout as any;
      (DiscordUtil as any).sendMessage = origSend;
      DiscordUtil.getGuildMember = origGetMember;
      (DiscordUtil as any).cleanUpAllChannelMessages = origClean;
      (DiscordUtil as any).moveToVC = origMoveToVC;
      (DiscordUtil as any).assignRole = origAssignRole;
      (DiscordUtil as any).batchRemoveRoleFromMembers = origBatchRem;
      (DiscordUtil as any).batchMoveMembersToChannel = origBatchMove;
      PrismaUtils.getDisplayNameWithTitle = origDisplayName;
      SeasonService.afterGameSaved = origAfterGameSaved;
      prismaClient.profile.findUnique = origProfileLookup;
      Channels.teamPicking = oldPicking;
      Channels.redTeamChat = oldRedChat;
      Channels.blueTeamChat = oldBlueChat;
    }
  }
);
