import { test } from "../framework/test";
import { assert, assertEqual as checkEqual } from "../framework/assert";

function assertEqual<T>(actual: T, expected: T): void {
  checkEqual(actual, expected, "Recovery state matches expected value");
}
import { AnniClass } from "@prisma/client";
import { EmbedBuilder, GuildMemberRoleManager } from "discord.js";
import { addPlayerListFields } from "../../src/util/PlayerListFields";
import { escapeIgn } from "../../src/util/Utils";
import { Channels } from "../../src/Channels";
import FixGameCommand from "../../src/commands/FixGameCommand";
import TeamCommand from "../../src/commands/TeamCommand";
import UnregisterCommand from "../../src/commands/UnregisterCommand";
import { createChatInputInteraction } from "../framework/mocks";
import { GameInstance } from "../../src/database/GameInstance";
import { GameRecoveryCoordinator } from "../../src/logic/ActiveGameRecovery";
import {
  applyRepair,
  repairFingerprint,
  repairFindings,
} from "../../src/logic/GameRepair";
import { MatchRecoveryGate } from "../../src/logic/MatchRecoveryGate";
import {
  eventDraftService,
  EventDraftView,
} from "../../src/logic/EventDraftService";
import { DraftTeamPickingSession } from "../../src/logic/teams/DraftTeamPickingSession";
import { RandomTeamPickingSession } from "../../src/logic/teams/RandomTeamPickingSession";
import { PermissionsUtil } from "../../src/util/PermissionsUtil";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import { prismaClient } from "../../src/database/prismaClient";
import {
  parseTeams,
  parseRegistration,
} from "../../src/logic/DiscordGameRecovery";
import RegisteredCommand from "../../src/commands/RegisteredCommand";
import RecoverGameCommand from "../../src/commands/RecoverGameCommand";

const player = (id: string, captain = false) =>
  ({
    playerId: "player-" + id,
    discordSnowflake: id,
    ignUsed: id,
    captain,
    elo: 1000,
  }) as any;

function rejects(fn: () => unknown, text: string) {
  let error = "";
  try {
    fn();
  } catch (e) {
    error = String(e);
  }
  assert(
    error.includes(text),
    `Expected rejection containing ${text}, got ${error}`
  );
}

async function fixture(
  fn: (f: {
    game: GameInstance;
    team: TeamCommand;
    fix: FixGameCommand;
    guild: any;
    setRole: (value: boolean) => void;
    channel: any;
  }) => Promise<void> | void
) {
  const oldTeam = TeamCommand.instance;
  const oldFeed = Channels.gameFeed;
  const oldPicking = Channels.teamPicking;
  const oldProfile = prismaClient.profile.findUnique;
  prismaClient.profile.findUnique = (async () =>
    null) as unknown as typeof oldProfile;
  const game = GameInstance.getInstance();
  GameRecoveryCoordinator.resetForTests();
  await MatchRecoveryGate.inspectPending(async () => []);
  game.reset();
  game.announced = true;
  game.gameId = game.getLifecycleToken();
  game.startTime = new Date(Date.now() + 60_000);
  game.teams.RED = [player("red", true)];
  game.teams.BLUE = [player("blue", true)];
  game.teams.UNDECIDED = [
    player("one"),
    player("two"),
    player("three"),
    player("four"),
  ];
  const team = new TeamCommand();
  let role = true;
  const guild = {
    id: "configured-guild",
    members: {
      fetch: async () => ({
        roles: {
          cache: new Map(
            role ? [[PermissionsUtil.config.roles.organiserRole, true]] : []
          ),
        },
      }),
    },
  };
  const channel = {
    id: "picking",
    guild,
    isSendable: () => true,
    send: async () => ({
      id: "new-message",
      edit: async () => {},
      delete: async () => {},
    }),
    messages: { fetch: async () => [] },
  };
  Channels.gameFeed = { guild } as any;
  Channels.teamPicking = channel as any;
  try {
    await fn({
      game,
      team,
      fix: new FixGameCommand(team),
      guild,
      setRole: (value) => {
        role = value;
      },
      channel,
    });
  } finally {
    if (team.teamPickingSession instanceof DraftTeamPickingSession)
      team.teamPickingSession.invalidateForRepair();
    TeamCommand.instance = oldTeam;
    Channels.gameFeed = oldFeed;
    Channels.teamPicking = oldPicking;
    prismaClient.profile.findUnique = oldProfile;
    game.reset();
    GameRecoveryCoordinator.resetForTests();
    await MatchRecoveryGate.inspectPending(async () => []);
  }
}

function draft(
  game: GameInstance,
  team: TeamCommand,
  mode: "draft" | "snake" = "draft",
  complete = false
) {
  const s = new DraftTeamPickingSession(mode);
  s.redCaptain = game.teams.RED[0];
  s.blueCaptain = game.teams.BLUE[0];
  s.turn = "RED";
  (s as any).firstPickTeam = "RED";
  s.proposedTeams = {
    RED: [...game.teams.RED],
    BLUE: [...game.teams.BLUE],
    UNDECIDED: [...game.teams.UNDECIDED],
  };
  if (complete) {
    s.proposedTeams.RED.push(...s.proposedTeams.UNDECIDED.slice(0, 2));
    s.proposedTeams.BLUE.push(...s.proposedTeams.UNDECIDED.slice(2));
    s.proposedTeams.UNDECIDED = [];
    s.finishedPicking = true;
  }
  team.teamPickingSession = s;
  return s;
}

function slash(
  guild: any,
  group: string,
  sub: string,
  fields: Record<string, string> = {}
) {
  const i: any = {
    guild,
    guildId: guild.id,
    user: { id: "organiser" },
    replied: false,
    replies: [],
    options: {
      getSubcommandGroup: () => group,
      getSubcommand: () => sub,
      getString: (key: string) =>
        fields[key] ?? (key === "reason" ? "Verified game incident" : null),
      getUser: (key: string) => ({ id: fields[key] }),
    },
    reply: async (payload: any) => {
      i.replied = true;
      i.replies.push(payload);
      return { resource: { message: { id: "preview-message" } } };
    },
  };
  return i;
}

function button(
  preview: any,
  guild: any,
  overrides: Record<string, unknown> = {}
) {
  const i: any = {
    guild,
    guildId: guild.id,
    user: { id: "organiser" },
    message: { id: "preview-message" },
    customId: preview.replies[0].components[0].components[0].data.custom_id,
    deferred: false,
    replies: [],
    reply: async (p: any) => {
      i.replies.push(p);
    },
    deferUpdate: async () => {
      i.deferred = true;
    },
    editReply: async (p: any) => {
      i.replies.push(p);
    },
    ...overrides,
  };
  return i;
}

test("fix-game has production command shape and rejects wrong guild/role", () =>
  fixture(async ({ fix, guild, setRole }) => {
    assertEqual(fix.data.toJSON().name, "fix-game");
    const wrong = slash({ ...guild, id: "foreign" }, "settings", "no-elo");
    await fix.execute(wrong);
    assert(
      wrong.replies[0].content.includes("Only verified organisers"),
      "Wrong guild blocked"
    );
    setRole(false);
    const unauthorised = slash(guild, "settings", "no-elo");
    await fix.execute(unauthorised);
    assert(
      unauthorised.replies[0].content.includes("Only verified organisers"),
      "Wrong role blocked"
    );
    setRole(true);
    const valid = slash(guild, "settings", "no-elo");
    await fix.execute(valid);
    assert(
      valid.replies[0].components.length === 1,
      "Organiser preview exists without debug gate"
    );
  }));

test("fix-game flat commands expose only relevant parameters and suggest safe repairs", () =>
  fixture(async ({ game, team, fix, guild }) => {
    const commands = fix.data.toJSON().options as any[];
    assert(
      commands.every((command) => command.type === 1),
      "No nested groups"
    );
    const options = (name: string) =>
      commands.find((c) => c.name === name).options;
    assertEqual(
      options("repair-draft")
        .map((o: any) => o.name)
        .join(","),
      "reason"
    );
    assert(
      options("draft-pick").find((o: any) => o.name === "player").autocomplete,
      "Draft player autocomplete"
    );
    assert(
      options("organiser-ban").find((o: any) => o.name === "class")
        .autocomplete,
      "Class autocomplete"
    );
    const session = draft(game, team, "snake");
    session.turn = "BLUE";
    const original = repairFingerprint(game, session);
    const status = slash(guild, "", "inspect");
    await fix.execute(status);
    assert(
      status.replies[0].content.includes("/fix-game repair-draft"),
      "Inspect suggests the new repair"
    );
    assertEqual(repairFingerprint(game, session), original);
    const preview = slash(guild, "", "repair-draft");
    await fix.execute(preview);
    assert(
      preview.replies[0].content.includes("BLUE → RED"),
      "Correct turn derived without input"
    );
    assertEqual(session.turn, "BLUE");
    await fix.handleButtonPress(button(preview, guild));
    assertEqual(session.turn, "RED");
    const pick = slash(guild, "", "draft-pick", { player: "one" });
    await fix.execute(pick);
    await fix.handleButtonPress(button(pick, guild));
    assert(
      session.proposedTeams.RED.some((p) => p.discordSnowflake === "one"),
      "New flat player option resolves stable ID"
    );
  }));

test("fix-game autocomplete is authorised, context-aware, bounded and read-only", () =>
  fixture(async ({ game, team, fix, guild, setRole }) => {
    const suggest = async (
      sub: string,
      name: string,
      value = "",
      fields: Record<string, string> = {}
    ) => {
      let choices: { name: string; value: string }[] = [];
      await fix.handleAutocomplete({
        guild,
        guildId: guild.id,
        member: await guild.members.fetch(),
        user: { id: "organiser" },
        options: {
          getSubcommand: () => sub,
          getFocused: () => ({ name, value }),
          getString: (key: string) => fields[key] ?? null,
        },
        respond: async (result: typeof choices) => {
          choices = result;
        },
      } as any);
      return choices.map((choice) => choice.value);
    };
    const session = draft(game, team);
    const original = repairFingerprint(game, session);
    assertEqual(
      (await suggest("draft-pick", "player")).sort().join(","),
      "four,one,three,two"
    );
    assertEqual(
      (await suggest("draft-pick", "player", "ONE")).join(","),
      "one"
    );
    assertEqual(repairFingerprint(game, session), original);
    setRole(false);
    assertEqual((await suggest("draft-pick", "player")).length, 0);
    setRole(true);
    game.settings.organiserBannedClasses.push(AnniClass.SNIPER);
    assertEqual(
      (await suggest("organiser-ban", "class", "", { action: "remove" })).join(
        ","
      ),
      "SNIPER"
    );
    const add = await suggest("organiser-ban", "class", "", { action: "add" });
    assertEqual(add.length, 25);
    assertEqual(
      (await suggest("organiser-ban", "class", "sniper", { action: "add" }))
        .length,
      0
    );
    session.invalidateForRepair();
    team.teamPickingSession = undefined;
    game.teams.RED.push(...game.teams.UNDECIDED.splice(0, 2));
    game.teams.BLUE.push(...game.teams.UNDECIDED.splice(0));
    game.changeHowTeamsDecided("DRAFT");
    game.isFinished = true;
    assertEqual(
      (await suggest("add-mvp-vote", "target", "", { voter: "red" }))
        .sort()
        .join(","),
      "one,two"
    );
    const vote = slash(guild, "", "add-mvp-vote", {
      voter: "red",
      target: "one",
    });
    await fix.execute(vote);
    await fix.handleButtonPress(button(vote, guild));
    assertEqual(game.mvpVotes.RED.one, 1);
    assert(
      !(await suggest("add-mvp-vote", "voter")).includes("red"),
      "Recorded voters excluded"
    );
  }));

test("fix-game confirmation is user, message and guild bound, single-use and rechecks role", () =>
  fixture(async ({ game, fix, guild, setRole }) => {
    const p = slash(guild, "settings", "no-elo");
    await fix.execute(p);
    for (const change of [
      { user: { id: "other" } },
      { message: { id: "other" } },
      { guildId: "other" },
    ]) {
      await fix.handleButtonPress(button(p, guild, change));
      assert(!game.organiserNoElo, "Foreign confirmation rejected");
    }
    setRole(false);
    await fix.handleButtonPress(button(p, guild));
    assert(!game.organiserNoElo, "Revoked role rejected");
    setRole(true);
    await fix.handleButtonPress(button(p, guild));
    assert(!game.organiserNoElo, "Consumed confirmation cannot be replayed");
    const q = slash(guild, "settings", "no-elo");
    await fix.execute(q);
    game.isDoubleElo = false;
    const b = button(q, guild);
    await Promise.all([
      fix.handleButtonPress(b),
      fix.handleButtonPress(button(q, guild)),
    ]);
    assert(
      game.organiserNoElo && game.noElo,
      "Exactly one concurrent repair applied"
    );
  }));

test("fix-game rejects expired, changed roster and stale lifecycle previews", () =>
  fixture(async ({ game, fix, guild }) => {
    const expired = slash(guild, "settings", "no-elo");
    await fix.execute(expired);
    const oldNow = Date.now;
    try {
      Date.now = () => oldNow() + 121_000;
      await fix.handleButtonPress(button(expired, guild));
    } finally {
      Date.now = oldNow;
    }
    assert(!game.organiserNoElo, "Expired preview rejected");
    const roster = slash(guild, "settings", "no-elo");
    await fix.execute(roster);
    game.teams.UNDECIDED.push(player("late"));
    await fix.handleButtonPress(button(roster, guild));
    assert(!game.organiserNoElo, "Roster change invalidates preview");
    const old = slash(guild, "settings", "no-elo");
    await fix.execute(old);
    game.reset();
    await fix.handleButtonPress(button(old, guild));
    assert(!game.organiserNoElo, "Old game preview rejected");
  }));

test("fix-game refuses live operations and unresolved persistence, never forces unlock", () =>
  fixture(async ({ game, fix, guild, team }) => {
    const p = slash(guild, "settings", "no-elo");
    await fix.execute(p);
    const release = GameRecoveryCoordinator.enterOperation()!;
    try {
      await fix.handleButtonPress(button(p, guild));
      assert(!game.organiserNoElo, "Active operation rejected");
      rejects(
        () => GameRecoveryCoordinator.runIdleRepair(() => true),
        "operation is active"
      );
    } finally {
      release();
    }
    MatchRecoveryGate.block("uncertain commit");
    rejects(() => applyRepair(game, team, { kind: "no-elo" }), "unresolved");
    assert(!game.organiserNoElo, "No override of persistence gate");
  }));

test("fix-game failed acknowledgement cannot mutate; failed result reply cannot undo or duplicate mutation", () =>
  fixture(async ({ game, fix, guild }) => {
    const p = slash(guild, "settings", "no-elo");
    await fix.execute(p);
    await fix.handleButtonPress(
      button(p, guild, {
        deferUpdate: async () => {
          throw Error("expired");
        },
      })
    );
    assert(!game.organiserNoElo, "No acknowledgement, no mutation");
    const q = slash(guild, "settings", "no-elo");
    await fix.execute(q);
    await fix.handleButtonPress(
      button(q, guild, {
        editReply: async () => {
          throw Error("Discord unavailable");
        },
      })
    );
    assert(
      game.organiserNoElo,
      "Authoritative mutation survived response failure"
    );
    const repeat = button(q, guild);
    await fix.handleButtonPress(repeat);
    assert(
      repeat.replies[0].content.includes("expired"),
      "Consumed repair not retried"
    );
  }));

test("fix-game clears stale random session and refuses to discard uncommitted draft picks", () =>
  fixture(({ game, team }) => {
    const preview = new RandomTeamPickingSession();
    team.teamPickingSession = preview;
    const original = game
      .getPlayers()
      .map((p) => p.discordSnowflake)
      .join(",");
    applyRepair(game, team, { kind: "clear-session" });
    assert(
      !team.teamPickingSession && preview.state === "cancelled",
      "Preview invalidated"
    );
    assertEqual(
      game
        .getPlayers()
        .map((p) => p.discordSnowflake)
        .join(","),
      original
    );
    const s = draft(game, team);
    s.proposedTeams.RED.push(s.proposedTeams.UNDECIDED.shift()!);
    rejects(
      () => applyRepair(game, team, { kind: "clear-session" }),
      "Uncommitted draft picks"
    );
    assert(team.teamPickingSession === s, "Progress preserved");
  }));

test("fix-game commits valid completed draft even with stale finalised session status and preserves late signup once", () =>
  fixture(({ game, team }) => {
    const s = draft(game, team, "snake", true);
    s.state = "finalized";
    const late = player("late");
    game.teams.UNDECIDED.push(late);
    game.lateSignups.add("late");
    s.proposedTeams.UNDECIDED.push(late);
    applyRepair(game, team, { kind: "finalise" });
    assertEqual(game.teamsDecidedBy, "SNAKE_DRAFT");
    assertEqual(game.teams.RED.length, 3);
    assertEqual(game.teams.BLUE.length, 3);
    assertEqual(game.teams.UNDECIDED.length, 1);
    assertEqual(game.getPlayers().length, 7);
    applyRepair(game, team, { kind: "unfinalise" });
    assert(
      !game.teamsDecidedBy && !team.teamPickingSession,
      "Only marker and session cleared"
    );
    assertEqual(game.teams.RED.length, 3);
    assertEqual(game.teams.BLUE.length, 3);
  }));

test("fix-game rejects incomplete/duplicate/departed draft proposals without partial commitment", () =>
  fixture(({ game, team }) => {
    const s = draft(game, team, "draft", true);
    const original = repairFingerprint(game, s);
    s.finishedPicking = false;
    rejects(
      () => applyRepair(game, team, { kind: "finalise" }),
      "not complete"
    );
    s.finishedPicking = true;
    s.proposedTeams.BLUE.push(s.proposedTeams.RED[1]);
    rejects(() => applyRepair(game, team, { kind: "finalise" }), "duplicate");
    s.proposedTeams.BLUE.pop();
    s.proposedTeams.RED.push(player("departed"));
    rejects(() => applyRepair(game, team, { kind: "finalise" }), "departed");
    s.proposedTeams.RED.pop();
    const originalPlayer = s.proposedTeams.RED.pop()!;
    s.proposedTeams.UNDECIDED.push(originalPlayer);
    rejects(
      () => applyRepair(game, team, { kind: "finalise" }),
      "original draft player remains unassigned"
    );
    s.proposedTeams.UNDECIDED.pop();
    s.proposedTeams.RED.push(originalPlayer);
    assertEqual(repairFingerprint(game, s), original);
  }));

test("fix-game never invents a manual selection method or loses undecided players", () =>
  fixture(({ game, team }) => {
    rejects(
      () => applyRepair(game, team, { kind: "finalise" }),
      "selection method required"
    );
    rejects(
      () => applyRepair(game, team, { kind: "finalise", method: "ELO" }),
      "all registered"
    );
    game.teams.RED.push(...game.teams.UNDECIDED.splice(0, 2));
    game.teams.BLUE.push(...game.teams.UNDECIDED.splice(0));
    const late = player("late");
    game.teams.UNDECIDED.push(late);
    game.addLateSignup("late");
    applyRepair(game, team, { kind: "finalise", method: "ELO" });
    assert(
      game.hasFinalizedPlayableTeams(),
      "Valid manually assembled teams can be committed with a late signup waiting"
    );
    assertEqual(game.teams.UNDECIDED[0], late);
  }));

test("fix-game restores only the selection marker on a started match for every method", () =>
  fixture(async ({ game, team, fix, guild }) => {
    const methods = [
      "DRAFT",
      "SNAKE_DRAFT",
      "RANDOMISED",
      "ELO",
      "BALANCE",
    ] as const;
    const commands = fix.data.toJSON().options as any[];
    const choices = commands
      .find((s) => s.name === "finalise")
      .options.find((o: any) => o.name === "method").choices;
    assertEqual(
      choices
        .map((c: any) => c.value)
        .sort()
        .join(","),
      [...methods].sort().join(",")
    );
    game.teams.RED.push(...game.teams.UNDECIDED.splice(0, 2));
    game.teams.BLUE.push(...game.teams.UNDECIDED.splice(0, 1));
    game.lateSignups.add(game.teams.UNDECIDED[0].discordSnowflake);
    game.tryBeginGameStart();
    game.completeGameStart();
    const roster = game.teams;
    const original = repairFingerprint(game, team.teamPickingSession);
    for (const method of methods) {
      const preview = await confirmRepair(fix, guild, "", "finalise", {
        method,
      });
      assert(
        preview.replies[0].content.includes("undecided 1"),
        "Preview preserves spare registration"
      );
      assertEqual(game.teamsDecidedBy, method);
      assertEqual(game.teams, roster);
      assertEqual(game.getGameStartStatus(), "started");
      assert(
        game.hasFinalizedPlayableTeams(),
        "Normal end eligibility restored"
      );
      game.changeHowTeamsDecided(null);
      assertEqual(repairFingerprint(game, team.teamPickingSession), original);
    }
    const s = draft(game, team);
    s.state = "finalized";
    const before = repairFingerprint(game, s);
    applyRepair(game, team, { kind: "finalise", method: "DRAFT" });
    assertEqual(game.teams, roster);
    assertEqual(team.teamPickingSession, s);
    game.changeHowTeamsDecided(null);
    assertEqual(repairFingerprint(game, s), before);
  }));

test("fix-game live finalisation fails closed on unsafe or ambiguous state", () =>
  fixture(async ({ game, team }) => {
    const repair = { kind: "finalise", method: "SNAKE_DRAFT" } as const;
    game.tryBeginGameStart();
    rejects(() => applyRepair(game, team, repair), "active/unresolved");
    game.completeGameStart();
    rejects(
      () => applyRepair(game, team, { kind: "finalise" }),
      "selection method required"
    );
    const blue = game.teams.BLUE.pop()!;
    rejects(() => applyRepair(game, team, repair), "Both RED and BLUE");
    game.teams.BLUE.push(blue);
    const s = draft(game, team);
    rejects(() => applyRepair(game, team, repair), "Unresolved team picking");
    s.state = "finalized";
    game.isFinished = true;
    rejects(() => applyRepair(game, team, repair), "End/result evidence");
    game.isFinished = false;
    game.endTime = new Date();
    rejects(() => applyRepair(game, team, repair), "End/result evidence");
    game.endTime = undefined;
    game.teams.RED.push(game.teams.BLUE[0]);
    rejects(() => applyRepair(game, team, repair), "Duplicate roster");
    game.teams.RED.pop();
    game.changeHowTeamsDecided("ELO");
    rejects(() => applyRepair(game, team, repair), "already finalised");
    assertEqual(game.teamsDecidedBy, "ELO");
  }));

test("fix-game repairs only a provable snake turn and records a normal pick on behalf of a captain", () =>
  fixture(async ({ game, team, fix, guild }) => {
    const s = draft(game, team, "snake");
    s.turn = "BLUE";
    rejects(
      () => applyRepair(game, team, { kind: "set-turn", team: "BLUE" }),
      "does not match"
    );
    applyRepair(game, team, { kind: "set-turn", team: "RED" });
    assertEqual(s.turn, "RED");
    const pick = slash(guild, "draft", "pick", { player: "one" });
    await fix.execute(pick);
    await fix.handleButtonPress(button(pick, guild));
    assertEqual(s.proposedTeams.RED[1].discordSnowflake, "one");
    assertEqual(s.turn, "BLUE");
    assertEqual(s.inspectRepairProgress().totalPicksMade, 1);
    assertEqual(s.proposedTeams.RED[1].draftSlotPlacement, 1);
    const p2 = slash(guild, "draft", "pick", { player: "two" });
    await fix.execute(p2);
    await fix.handleButtonPress(button(p2, guild));
    assertEqual(s.turn, "BLUE");
    assertEqual(s.inspectRepairProgress().totalPicksMade, 2);
    assertEqual(s.proposedTeams.BLUE[1].discordSnowflake, "two");
    assertEqual(game.getPlayers().length, 6);
  }));

test("fix-game draft pick presentation failures preserve normal progress and completion", () =>
  fixture(async ({ game, team, channel }) => {
    const s = draft(game, team, "draft");
    channel.send = async () => {
      throw Error("Discord unavailable");
    };
    channel.messages.fetch = async () => {
      throw Error("Discord unavailable");
    };
    s.embedMessage = {
      edit: async () => {
        throw Error("Discord unavailable");
      },
    } as any;
    await s.repairPick(game, "one");
    assertEqual(s.turn, "BLUE");
    await s.repairPick(game, "two");
    assertEqual(s.turn, "RED");
    await s.repairPick(game, "three");
    assert(
      s.finishedPicking && s.state === "inProgress",
      "No finalisation message needed to finish picking"
    );
    applyRepair(game, team, { kind: "finalise" });
    assert(
      game.hasFinalizedPlayableTeams(),
      "Valid proposal can still be committed"
    );
    assertEqual(game.getPlayers().length, 6);
  }));

test("normal draft acceptance commits after acknowledgement even when edit and announcement both fail", () =>
  fixture(async ({ game, team, channel, guild }) => {
    const s = draft(game, team, "draft", true);
    s.finalizeMessage = {
      edit: async () => {
        throw Error("edit unavailable");
      },
    } as any;
    channel.send = async () => {
      throw Error("send unavailable");
    };
    guild.members.cache = new Map([
      [
        "organiser",
        {
          roles: {
            cache: new Map([
              [PermissionsUtil.config.roles.organiserRole, true],
            ]),
          },
        },
      ],
    ]);
    const i: any = {
      guild,
      channel,
      user: { id: "organiser" },
      customId: "draft-accept",
      deferUpdate: async () => {
        throw Error("expired");
      },
    };
    let failed = false;
    try {
      await s.handleInteraction(i);
    } catch {
      failed = true;
    }
    assert(
      failed && !game.teamsDecidedBy,
      "Expired acknowledgement leaves state untouched"
    );
    i.deferUpdate = async () => {};
    await s.handleInteraction(i);
    assertEqual(s.state, "finalized");
    assertEqual(game.teamsDecidedBy, "DRAFT");
    assertEqual(game.getPlayers().length, 6);
  }));

test("fix-game conservative pre-start restoration preserves match identity and rejects end evidence", () =>
  fixture(({ game, team }) => {
    const id = game.gameId;
    game.tryBeginGameStart();
    rejects(
      () => applyRepair(game, team, { kind: "restore-prestart" }),
      "active/unresolved"
    );
    game.completeGameStart();
    game.isFinished = true;
    applyRepair(game, team, { kind: "restore-prestart" });
    assertEqual(game.getGameStartStatus(), "idle");
    assertEqual(game.isFinished, false);
    assertEqual(game.gameId, id);
    game.isFinished = true;
    game.endTime = new Date();
    rejects(
      () => applyRepair(game, team, { kind: "restore-prestart" }),
      "End/result evidence"
    );
  }));

test("fix-game state start preserves a 12v12 roster and skips the normal start workflow", () =>
  fixture(async ({ game, team, fix, guild }) => {
    game.teams.RED.push(
      ...Array.from({ length: 11 }, (_, i) => player("r" + i))
    );
    game.teams.BLUE.push(
      ...Array.from({ length: 11 }, (_, i) => player("b" + i))
    );
    game.teams.UNDECIDED = [player("spare")];
    game.lateSignups.add("spare");
    game.isFinished = false;
    game.changeHowTeamsDecided("SNAKE_DRAFT");
    const id = game.gameId;
    const roster = game.teams;
    const original = repairFingerprint(game, team.teamPickingSession);
    const preview = await confirmRepair(fix, guild, "", "start");
    assert(
      preview.replies[0].content.includes("No voice moves"),
      "Explicit state-only preview"
    );
    assertEqual(game.getGameStartStatus(), "started");
    assertEqual(game.teamsDecidedBy, "SNAKE_DRAFT");
    assertEqual(game.gameId, id);
    assertEqual(game.teams, roster);
    assertEqual(game.noElo, false);
    assert(game.hasFinalizedPlayableTeams(), "Normal end eligibility");
    rejects(
      () => applyRepair(game, team, { kind: "start" }),
      "already started"
    );
    applyRepair(game, team, { kind: "restore-prestart" });
    assertEqual(repairFingerprint(game, team.teamPickingSession), original);
    game.changeHowTeamsDecided(null);
    await confirmRepair(fix, guild, "", "start", { method: "DRAFT" });
    assertEqual(game.getGameStartStatus(), "started");
    assertEqual(game.teamsDecidedBy, "DRAFT");
    assertEqual(game.teams, roster);
    assertEqual(game.teams.UNDECIDED.length, 1);
  }));

test("fix-game state start enforces lifecycle, roster and rating safeguards", () =>
  fixture(async ({ game, team }) => {
    const repair = { kind: "start", method: "ELO" } as const;
    rejects(
      () => applyRepair(game, team, { kind: "start" }),
      "selection method required"
    );
    const blue = game.teams.BLUE.pop()!;
    rejects(() => applyRepair(game, team, repair), "Both RED and BLUE");
    game.teams.BLUE.push(blue);
    game.teamsDecidedBy = "BALANCE";
    rejects(() => applyRepair(game, team, repair), "omit method");
    game.changeHowTeamsDecided(null);
    const s = draft(game, team);
    rejects(() => applyRepair(game, team, repair), "Unresolved team picking");
    s.state = "finalized";
    game.tryBeginGameStart();
    rejects(() => applyRepair(game, team, repair), "active/unresolved");
    game.releaseGameStart();
    game.endTime = new Date();
    rejects(() => applyRepair(game, team, repair), "End/result evidence");
    game.endTime = undefined;
    game.organiserNoElo = true;
    game.isDoubleElo = true;
    rejects(() => applyRepair(game, team, repair), "conflicts with Double Elo");
    game.organiserNoElo = false;
    game.isDoubleElo = false;
    applyRepair(game, team, repair);
    assertEqual(game.getGameStartStatus(), "started");
    assertEqual(game.noElo, true);
    assertEqual(game.organiserNoElo, false);
  }));

test("fix-game MVP repairs keep voters and totals consistent; No Elo cannot force rated game", () =>
  fixture(({ game, team }) => {
    game.teams.RED.push(...game.teams.UNDECIDED.splice(0, 2));
    game.teams.BLUE.push(...game.teams.UNDECIDED.splice(0));
    game.changeHowTeamsDecided("DRAFT");
    game.isFinished = true;
    applyRepair(game, team, { kind: "add-vote", voter: "red", target: "one" });
    assert(
      game.hasVotedMvp("red") && game.mvpVotes.RED.one === 1,
      "Verified vote recorded normally"
    );
    rejects(
      () =>
        applyRepair(game, team, {
          kind: "add-vote",
          voter: "red",
          target: "one",
        }),
      "already recorded"
    );
    rejects(
      () =>
        applyRepair(game, team, {
          kind: "add-vote",
          voter: "one",
          target: "red",
        }),
      "Invalid"
    );
    rejects(
      () =>
        applyRepair(game, team, {
          kind: "add-vote",
          voter: "one",
          target: "three",
        }),
      "Invalid"
    );
    applyRepair(game, team, { kind: "reset-mvp" });
    assert(
      !game.hasVotedMvp("red") && !Object.keys(game.mvpVotes.RED).length,
      "Both ledgers reset"
    );
    game.isDoubleElo = true;
    applyRepair(game, team, { kind: "no-elo" });
    assert(
      game.noElo && game.organiserNoElo && !game.isDoubleElo,
      "Safe unrated correction"
    );
  }));

test("MVP shutdown rejects late votes and announcement failure preserves selected winners", () =>
  fixture(async ({ game, team }) => {
    game.teams.RED.push(...game.teams.UNDECIDED.splice(0, 2));
    game.teams.BLUE.push(...game.teams.UNDECIDED.splice(0));
    game.changeHowTeamsDecided("DRAFT");
    game.isFinished = true;
    applyRepair(game, team, { kind: "add-vote", voter: "red", target: "one" });
    applyRepair(game, team, {
      kind: "add-vote",
      voter: "blue",
      target: "three",
    });
    game.isRestarting = true;
    assert(!!game.voteMvp("two", "one").error, "Late vote rejected");
    const send = DiscordUtil.sendMessage;
    try {
      DiscordUtil.sendMessage = async () => {
        throw new Error("Discord notification unavailable");
      };
      await game.countMVPVotes();
      assertEqual(game.MVPPlayerRed, "one");
      assertEqual(game.MVPPlayerBlue, "three");
      assertEqual(game.mvpVotes.RED.one, 1);
    } finally {
      DiscordUtil.sendMessage = send;
    }
  }));

test("fix-game reset bans keeps organiser ownership and all captain metadata consistent", () =>
  fixture(({ game, team }) => {
    game.classBanMode = "opponentOnly";
    game.settings.organiserBannedClasses = [AnniClass.SNIPER];
    game.settings.sharedCaptainBannedClasses = [AnniClass.SCOUT];
    game.settings.nonSharedCaptainBannedClasses.RED = [AnniClass.ARCHER];
    game.markCaptainHasBanned("red");
    game.lockCaptainBan("red");
    rejects(
      () =>
        applyRepair(game, team, {
          kind: "organiser-ban",
          action: "add",
          value: AnniClass.SCOUT,
        }),
      "already banned"
    );
    applyRepair(game, team, { kind: "reset-captain-bans" });
    assertEqual(game.getTotalCaptainBans(), 0);
    assert(!game.isCaptainBanLocked("red"), "Captain unlocked");
    assertEqual(game.settings.sharedCaptainBannedClasses.length, 0);
    assertEqual(game.settings.nonSharedCaptainBannedClasses.RED.length, 0);
    assertEqual(game.settings.organiserBannedClasses[0], AnniClass.SNIPER);
    applyRepair(game, team, {
      kind: "organiser-ban",
      action: "remove",
      value: AnniClass.SNIPER,
    });
    game.settings.modifiers = [{ category: "Swapper", name: "Yes" }];
    rejects(
      () =>
        applyRepair(game, team, {
          kind: "organiser-ban",
          action: "add",
          value: AnniClass.SWAPPER,
        }),
      "protected"
    );
    game.markClassBansAnnounced();
    rejects(
      () => applyRepair(game, team, { kind: "reset-captain-bans" }),
      "already announced"
    );
  }));

test("fix-game scenario mutations fail closed and validation remains read-only", () =>
  fixture(({ game, team }) => {
    game.announced = false;
    game.scenarios.configure("captains-wildcards");
    game.announced = true;
    rejects(
      () => applyRepair(game, team, { kind: "no-elo" }),
      "Scenario-specific"
    );
    const original = repairFingerprint(game, team.teamPickingSession);
    repairFindings(game, team.teamPickingSession);
    assertEqual(repairFingerprint(game, team.teamPickingSession), original);
  }));

function assertArrayEqual(actual: string[], expected: string[]) {
  assertEqual(JSON.stringify(actual), JSON.stringify(expected));
}

async function confirmRepair(
  fix: FixGameCommand,
  guild: any,
  group: string,
  sub: string,
  fields: Record<string, string> = {}
) {
  const preview = slash(guild, group, sub, fields);
  await fix.execute(preview);
  assert(preview.replies[0]?.components?.length, "Repair preview created");
  const confirmation = button(preview, guild);
  await fix.handleButtonPress(confirmation);
  assert(
    confirmation.replies[0]?.content.startsWith("Applied:"),
    "Repair confirmation applied: " + confirmation.replies[0]?.content
  );
  return preview;
}

test("Event ownership blocks repair timer rearming and manual picks at confirmation", () =>
  fixture(async ({ game, team, fix, guild }) => {
    const session = draft(game, team);
    const old = eventDraftService.getActiveDraftByGuild;
    try {
      for (const [group, sub, fields] of [
        ["draft", "set-turn", { team: "RED" }],
        ["teams", "resume", {}],
        ["draft", "pick", { player: "one" }],
      ] as const) {
        const preview = slash(guild, group, sub, fields);
        await fix.execute(preview);
        assert(
          preview.replies[0]?.components?.length,
          "Valid repair preview before ownership change"
        );
        const before = repairFingerprint(game, session);
        eventDraftService.getActiveDraftByGuild = async () =>
          ({
            draft: { pickingChannelId: "picking", status: "ACTIVE" },
          }) as EventDraftView;
        const confirmation = button(preview, guild);
        await fix.handleButtonPress(confirmation);
        assert(
          confirmation.replies[0]?.content.includes("Finish or cancel"),
          "Repair refused: " + sub
        );
        assertEqual(repairFingerprint(game, session), before);
        eventDraftService.getActiveDraftByGuild = old;
      }
    } finally {
      eventDraftService.getActiveDraftByGuild = old;
    }
  }));

function captainPick(
  team: TeamCommand,
  channel: any,
  captain: string,
  ign: string
) {
  return team.handleTeamPickingMessage({
    channel,
    author: { id: captain, bot: false },
    content: ign,
    mentions: { users: new Map() },
    delete: async () => {},
  } as any);
}

for (const mode of ["draft", "snake"] as const) {
  test(
    mode +
      " picks escaped IGNs and explains unavailable players without guessing",
    () =>
      fixture(async ({ game, team, channel }) => {
        game.teams.UNDECIDED[0].ignUsed = "__Ericc__";
        game.teams.UNDECIDED[1].ignUsed = "Ericc";
        game.teams.UNDECIDED[2].ignUsed = "Alex";
        game.teams.UNDECIDED[3].ignUsed = "Alec";
        const session = draft(game, team, mode);
        const sent: string[] = [];
        channel.send = async (payload: any) => {
          if (typeof payload === "string") sent.push(payload);
          return { edit: async () => {}, delete: async () => {} };
        };
        const pick = (ign: string, id?: string, author = "red") =>
          team.handleTeamPickingMessage({
            channel,
            author: { id: author, bot: false },
            content: ign,
            mentions: { users: new Map(id ? [[id, { id }]] : []) },
            delete: async () => {},
          } as any);
        const rejectsPick = async (
          ign: string,
          expected: string,
          id?: string
        ) => {
          const before = JSON.stringify(session.proposedTeams);
          const turn = session.turn;
          await pick(ign, id);
          assert(
            sent.at(-1)?.includes(expected),
            "Expected " + expected + ", got " + sent.at(-1)
          );
          assertEqual(JSON.stringify(session.proposedTeams), before);
          assertEqual(session.turn, turn);
        };
        const late = player("LateOne");
        const late2 = player("LateTwo");
        const odd = player("LateOdd");
        game.teams.UNDECIDED.push(late, late2, odd);
        for (const p of [late, late2, odd]) await session.registerLateSignup(p);

        await rejectsPick("LateOne", "remaining regular players first");
        await rejectsPick(
          "<@LateOdd>",
          "waiting for another signup",
          "LateOdd"
        );
        await rejectsPick("red", "RED captain");
        await rejectsPick("<@blue>", "BLUE captain", "blue");
        await rejectsPick("Alx", "Did you mean **Alex**");
        await rejectsPick("Alen", "**Alex**, **Alec**");
        await rejectsPick(
          String.fromCharCode(96) + "Ericc" + String.fromCharCode(96),
          "No registered player"
        );
        await rejectsPick("UnknownUser", "No registered player");
        await rejectsPick(
          "<@unknown>",
          "not registered for this game",
          "unknown"
        );
        (session as any).pendingVeto = { affected: "RED", target: "one" };
        await rejectsPick(escapeIgn("__Ericc__"), "vetoed for this pick");
        await rejectsPick("<@one>", "vetoed for this pick", "one");
        (session as any).pendingVeto = undefined;
        await pick("  " + escapeIgn("__ERICC__") + "  ", undefined, "blue");
        assertEqual(session.proposedTeams.UNDECIDED.length, 4);
        await pick("  " + escapeIgn("__ERICC__") + "  ");
        assert(
          session.proposedTeams.RED.some((p) => p.ignUsed === "__Ericc__"),
          "Escaped exact IGN picked"
        );
        assert(
          session.proposedTeams.UNDECIDED.some((p) => p.ignUsed === "Ericc"),
          "Distinct IGN not picked"
        );
        assertEqual(session.turn, "BLUE");
        await pick("__Ericc__", undefined, "blue");
        assert(
          sent.at(-1)?.includes("already been drafted to RED"),
          "Already-picked feedback"
        );
        await pick("Ericc", undefined, "blue");
        assert(
          session.proposedTeams.BLUE.some((p) => p.ignUsed === "Ericc"),
          "Exact plain IGN picked"
        );
      })
  );

  test(
    mode +
      " distinguishes late-pick eligibility and registered players outside the draft",
    () =>
      fixture(async ({ game, team, channel }) => {
        const session = draft(game, team, mode);
        session.proposedTeams.UNDECIDED = [];
        const late = player("__Ericc__");
        const late2 = player("LateTwo");
        const odd = player("LateOdd");
        const afterCutoff = player("AfterCutoff");
        game.teams.UNDECIDED.push(late, late2, odd, afterCutoff);
        for (const p of [late, late2, odd]) await session.registerLateSignup(p);
        const sent: string[] = [];
        channel.send = async (payload: any) => {
          if (typeof payload === "string") sent.push(payload);
          return { edit: async () => {}, delete: async () => {} };
        };
        await captainPick(team, channel, "red", "LateOdd");
        assert(
          sent.at(-1)?.includes("not eligible for this draft"),
          "Odd late signup not eligible"
        );
        await captainPick(team, channel, "red", "AfterCutoff");
        assert(
          sent
            .at(-1)
            ?.includes("registered but is not in the current draft pool"),
          "Registered outside pool"
        );
        await captainPick(team, channel, "red", "Ericc");
        assert(
          session.proposedTeams.RED.includes(late),
          "Unique missing-underscore late signup picked"
        );
        assertEqual(session.lateSignups.length, 2);
      })
  );
  test(
    mode +
      " auto-picks only a unique high-confidence typo across the whole roster",
    () =>
      fixture(async ({ game, team, channel }) => {
        const [target, rival, third, fourth] = game.teams.UNDECIDED;
        target.ignUsed = "Ericc";
        rival.ignUsed = "__Ericc__";
        third.ignUsed = "Alex";
        fourth.ignUsed = "OtherName";
        const session = draft(game, team, mode);
        const sent: string[] = [];
        channel.send = async (payload: any) => {
          if (typeof payload === "string") sent.push(payload);
          return { edit: async () => {}, delete: async () => {} };
        };
        const reject = async (ign: string, expected: string) => {
          const before = JSON.stringify(session.proposedTeams);
          await captainPick(team, channel, "red", ign);
          assert(
            sent.at(-1)?.includes(expected),
            "Expected " + expected + ", got " + sent.at(-1)
          );
          assertEqual(JSON.stringify(session.proposedTeams), before);
          assertEqual(session.turn, "RED");
        };
        await reject("Eriic", "Did you mean");
        assert(
          sent.at(-1)?.includes(escapeIgn("__Ericc__")),
          "Underscore variant also suggested"
        );
        (session as any).pendingVeto = {
          affected: "RED",
          target: rival.discordSnowflake,
        };
        await reject("Eriic", "vetoed for this pick");
        (session as any).pendingVeto = undefined;
        session.proposedTeams.UNDECIDED =
          session.proposedTeams.UNDECIDED.filter((p) => p !== rival);
        session.proposedTeams.BLUE.push(rival);
        await reject("Eriic", "already been drafted to BLUE");
        await reject("__Ericc__", "already been drafted to BLUE");
        const late = player("Alec");
        game.teams.UNDECIDED.push(late);
        await session.registerLateSignup(late);
        await reject("Alen", "late signup");
        await reject("Alecc", "late signup");
        await reject("Alx", "Did you mean **Alex**");
        await reject("OthrNme", "No registered player");
        await captainPick(team, channel, "blue", "Alxe");
        assert(
          session.proposedTeams.UNDECIDED.includes(third),
          "Wrong captain cannot fuzzy-pick"
        );
        await captainPick(team, channel, "red", "Alxe");
        assert(
          session.proposedTeams.RED.includes(third),
          "Unique adjacent swap picked"
        );
        assertEqual(session.turn, "BLUE");
      })
  );

  test(
    mode +
      " accepts single insertion, deletion and substitution for a unique eligible IGN",
    async () => {
      for (const typo of ["Playerr", "Playe", "Playar"]) {
        await fixture(async ({ game, team, channel }) => {
          const target = game.teams.UNDECIDED[0];
          target.ignUsed = "Player";
          const session = draft(game, team, mode);
          await captainPick(team, channel, "red", typo);
          assert(
            session.proposedTeams.RED.includes(target),
            "Expected automatic match for " + typo
          );
          assertEqual(session.turn, "BLUE");
        });
      }
    }
  );
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test("fix-game rejects a captain pick preview after normal picking advances the draft", () =>
  fixture(async ({ game, team, fix, guild, channel }) => {
    const s = draft(game, team, "snake");
    const preview = slash(guild, "draft", "pick", { player: "one" });
    await fix.execute(preview);
    await captainPick(team, channel, "red", "two");
    const confirmation = button(preview, guild);
    await fix.handleButtonPress(confirmation);
    assert(
      confirmation.replies[0].content.includes("changed since preview"),
      "Old preview rejected"
    );
    assertArrayEqual(
      s.proposedTeams.RED.map((p) => p.discordSnowflake),
      ["red", "two"]
    );
    assertArrayEqual(
      s.proposedTeams.UNDECIDED.map((p) => p.discordSnowflake),
      ["one", "three", "four"]
    );
    assertEqual(s.turn, "BLUE");
  }));

test("fix-game serializes an accepted manual pick with a competing captain pick", () =>
  fixture(async ({ game, team, fix, guild, channel }) => {
    const s = draft(game, team, "snake");
    const entered = gate();
    const release = gate();
    const preview = slash(guild, "draft", "pick", { player: "one" });
    await fix.execute(preview);
    const originalSend = channel.send;
    channel.send = async (...args: any[]) => {
      entered.release();
      await release.promise;
      return originalSend(...args);
    };
    const repair = fix.handleButtonPress(button(preview, guild));
    let normal: Promise<void> | undefined;
    try {
      await Promise.race([
        entered.promise,
        repair.then(() => {
          throw Error("Repair did not reach presentation");
        }),
      ]);
      normal = captainPick(team, channel, "red", "two");
    } finally {
      release.release();
      await Promise.all([repair, normal]);
    }
    assertArrayEqual(
      s.proposedTeams.RED.map((p) => p.discordSnowflake),
      ["red", "one"]
    );
    assertEqual(s.turn, "BLUE");
    assertEqual(s.inspectRepairProgress().totalPicksMade, 1);
    assertEqual(s.proposedTeams.UNDECIDED.length, 3);
  }));

test("fix-game rechecks state after asynchronous acknowledgement and organiser lookup", () =>
  fixture(async ({ game, team, fix, guild, channel }) => {
    const s = draft(game, team);
    const preview = slash(guild, "draft", "pick", { player: "one" });
    await fix.execute(preview);
    const entered = gate();
    const release = gate();
    const fetch = guild.members.fetch;
    guild.members.fetch = async () => {
      entered.release();
      await release.promise;
      return fetch();
    };
    const confirmation = button(preview, guild);
    const pending = fix.handleButtonPress(confirmation);
    try {
      await entered.promise;
      await captainPick(team, channel, "red", "two");
    } finally {
      release.release();
      await pending;
    }
    assert(
      confirmation.replies[0].content.includes("changed since preview"),
      "State checked after role fetch"
    );
    assertArrayEqual(
      s.proposedTeams.RED.map((p) => p.discordSnowflake),
      ["red", "two"]
    );
    assertEqual(s.turn, "BLUE");
  }));

test("fix-game competing distinct confirmations can commit only one pick", () =>
  fixture(async ({ game, team, fix, guild }) => {
    const session = draft(game, team, "snake");
    const first = slash(guild, "draft", "pick", { player: "one" });
    const second = slash(guild, "draft", "pick", { player: "two" });
    await fix.execute(first);
    await fix.execute(second);
    const a = button(first, guild);
    const b = button(second, guild);
    await Promise.all([fix.handleButtonPress(a), fix.handleButtonPress(b)]);
    const responses = [a, b].map((i) => i.replies[0].content);
    assertEqual(responses.filter((s) => s.startsWith("Applied:")).length, 1);
    assertEqual(session.inspectRepairProgress().totalPicksMade, 1);
    assertEqual(session.turn, "BLUE");
    assertEqual(session.proposedTeams.UNDECIDED.length, 3);
    assertEqual(game.getPlayers().length, 6);
  }));

test("fix-game preview cannot resurrect a player who unregisters from a repaired draft", () =>
  fixture(async ({ game, team, fix, guild }) => {
    const session = draft(game, team);
    await confirmRepair(fix, guild, "draft", "pick", { player: "one" });
    const preview = slash(guild, "draft", "pick", { player: "two" });
    await fix.execute(preview);
    guild.members.cache = new Map();
    const fetch = guild.members.fetch;
    guild.members.fetch = async () => {
      const member = await fetch();
      return { roles: { ...member.roles, remove: async () => {} } };
    };
    const unregister = createChatInputInteraction("two", {
      guild,
      channelId: PermissionsUtil.config.channels.registration,
    });
    await new UnregisterCommand(team).execute(unregister);
    assert(
      unregister.replies.some((r) =>
        r.payload?.content?.includes("successfully unregistered")
      ),
      "Ordinary unregister succeeded"
    );
    const confirmation = button(preview, guild);
    await fix.handleButtonPress(confirmation);
    assert(
      confirmation.replies[0].content.includes("changed since preview"),
      "Old repair cannot restore departed player"
    );
    assertEqual(
      game.getPlayers().some((p) => p.discordSnowflake === "two"),
      false
    );
    assertArrayEqual(
      session.proposedTeams.UNDECIDED.map((p) => p.discordSnowflake),
      ["three", "four"]
    );
    assertArrayEqual(
      session.proposedTeams.RED.map((p) => p.discordSnowflake),
      ["red", "one"]
    );
    assertEqual(session.turn, "BLUE");
  }));

test("fix-game multiple repairs permit normal snake draft continuation and safe unfinalisation", () =>
  fixture(async ({ game, team, fix, guild, channel }) => {
    const s = draft(game, team, "snake");
    s.turn = "BLUE";
    await confirmRepair(fix, guild, "draft", "set-turn", { team: "RED" });
    await confirmRepair(fix, guild, "draft", "pick", { player: "one" });
    await captainPick(team, channel, "blue", "two");
    assertEqual(s.turn, "BLUE");
    await captainPick(team, channel, "blue", "three");
    assert(s.finishedPicking, "Ordinary picks finish the repaired draft");
    await confirmRepair(fix, guild, "teams", "finalise");
    assertEqual(game.teamsDecidedBy, "SNAKE_DRAFT");
    assertArrayEqual(
      game.teams.RED.map((p) => p.discordSnowflake),
      ["red", "one", "four"]
    );
    assertArrayEqual(
      game.teams.BLUE.map((p) => p.discordSnowflake),
      ["blue", "two", "three"]
    );
    assertEqual(game.teams.UNDECIDED.length, 0);
    assert(
      game.getCaptainOfTeam("RED") === s.redCaptain &&
        game.getCaptainOfTeam("BLUE") === s.blueCaptain,
      "Original captain identity preserved"
    );
    assert(game.hasFinalizedPlayableTeams(), "Repaired teams playable");
    await confirmRepair(fix, guild, "teams", "unfinalise");
    assertEqual(game.getPlayers().length, 6);
    assert(
      !game.teamsDecidedBy && !team.teamPickingSession,
      "Unfinalisation clears marker and obsolete session"
    );
    assertArrayEqual(
      game.teams.RED.map((p) => p.discordSnowflake),
      ["red", "one", "four"]
    );
    assertArrayEqual(
      game.teams.BLUE.map((p) => p.discordSnowflake),
      ["blue", "two", "three"]
    );
  }));

test("fix-game repeated timer resumption invalidates old callbacks including same-team snake turns", () =>
  fixture(async ({ game, team, fix, guild, channel }) => {
    const s = draft(game, team, "snake");
    const originalSet = global.setTimeout;
    const originalClear = global.clearTimeout;
    type Timer = { run: () => void; delay: number; cleared: boolean };
    const timers: Timer[] = [];
    global.setTimeout = ((run: () => void, delay: number) => {
      const timer = { run, delay, cleared: false };
      timers.push(timer);
      return timer;
    }) as any;
    global.clearTimeout = ((timer: Timer) => {
      timer.cleared = true;
    }) as any;
    const currentAuto = () => timers.filter((t) => !t.cleared).at(-1)!;
    const drain = () => team.runRosterOperation(async () => {});
    try {
      await confirmRepair(fix, guild, "teams", "resume");
      const original = currentAuto();
      await confirmRepair(fix, guild, "teams", "resume");
      assert(original.cleared, "Previous auto timer cleared");
      assertEqual(timers.filter((t) => !t.cleared).length, 3);
      original.run(); // Model a callback already dispatched before clearTimeout.
      await drain();
      assertEqual(s.proposedTeams.UNDECIDED.length, 4);
      await captainPick(team, channel, "red", "one");
      const firstBlue = currentAuto();
      await confirmRepair(fix, guild, "draft", "pick", { player: "two" });
      assertEqual(s.turn, "BLUE");
      firstBlue.run();
      await drain();
      assertArrayEqual(
        s.proposedTeams.BLUE.map((p) => p.discordSnowflake),
        ["blue", "two"]
      );
      assertEqual(s.proposedTeams.UNDECIDED.length, 2);
      currentAuto().run();
      await drain();
      assert(
        s.finishedPicking,
        "Current auto timer legitimately completes the draft"
      );
      assertEqual(s.proposedTeams.RED.length, 3);
      assertEqual(s.proposedTeams.BLUE.length, 3);
      assertEqual(
        new Set(
          [...s.proposedTeams.RED, ...s.proposedTeams.BLUE].map(
            (p) => p.discordSnowflake
          )
        ).size,
        6
      );
      assertEqual(timers.filter((t) => !t.cleared).length, 0);
      original.run();
      await drain();
      assertEqual(s.proposedTeams.RED.length + s.proposedTeams.BLUE.length, 6);
    } finally {
      s.invalidateForRepair();
      global.setTimeout = originalSet;
      global.clearTimeout = originalClear;
    }
  }));

test("fix-game obsolete finalisation buttons cannot accept a replacement draft", () =>
  fixture(async ({ game, team, fix, guild }) => {
    const old = draft(game, team, "draft", true);
    old.finalizeMessage = { id: "old-finalisation" } as any;
    await confirmRepair(fix, guild, "teams", "finalise");
    await confirmRepair(fix, guild, "teams", "unfinalise");
    const roster = game.getPlayers();
    game.teams.RED = roster.filter((p) => p.discordSnowflake === "red");
    game.teams.BLUE = roster.filter((p) => p.discordSnowflake === "blue");
    game.teams.UNDECIDED = roster.filter((p) => !p.captain);
    const replacement = draft(game, team, "snake", true);
    replacement.finalizeMessage = { id: "new-finalisation" } as any;
    const responses: any[] = [];
    await team.handleButtonPress({
      guild,
      user: { id: "organiser" },
      customId: "draft-accept",
      message: { id: "old-finalisation" },
      reply: async (p: any) => {
        responses.push(p);
      },
      deferUpdate: async () => {
        throw Error("Stale button must not be acknowledged");
      },
    } as any);
    assert(
      responses[0].content.includes("old team-picking session"),
      "Obsolete button rejected"
    );
    assert(
      !game.teamsDecidedBy && replacement.state === "inProgress",
      "Replacement remains uncommitted"
    );
    assertEqual(game.getPlayers().length, 6);
  }));

test("random team acceptance requires acknowledgement but survives a failed preview edit", () =>
  fixture(async ({ game, team, guild }) => {
    const s = new RandomTeamPickingSession("random");
    team.teamPickingSession = s;
    await s.initialize({
      deferred: true,
      editReply: async () => ({
        edit: async () => {
          throw Error("Discord preview gone");
        },
      }),
    } as any);
    const roster = game
      .getPlayers()
      .map((p) => p.discordSnowflake)
      .sort();
    const redBefore = game.teams.RED.map((p) => p.discordSnowflake);
    let acknowledged = false;
    const interaction = {
      guild,
      customId: "random-team-accept",
      update: async () => {
        if (!acknowledged) throw Error("Expired interaction");
      },
    } as any;
    let failed = false;
    try {
      await s.handleInteraction(interaction);
    } catch {
      failed = true;
    }
    assert(
      failed && !game.teamsDecidedBy,
      "Failed acknowledgement cannot commit"
    );
    assertArrayEqual(
      game.teams.RED.map((p) => p.discordSnowflake),
      redBefore
    );
    acknowledged = true;
    await s.handleInteraction(interaction);
    assertEqual(game.teamsDecidedBy, "RANDOMISED");
    assertEqual(s.state, "finalized");
    assertArrayEqual(
      game
        .getPlayers()
        .map((p) => p.discordSnowflake)
        .sort(),
      roster
    );
    assert(
      game.hasFinalizedPlayableTeams(),
      "Committed preview remains playable"
    );
  }));

for (const mode of ["draft", "snake"] as const) {
  test(`fix-game repairs a reopened ${mode === "draft" ? "ordinary" : "snake"} draft without changing late turn order`, () =>
    fixture(async ({ game, team, fix, guild, channel }) => {
      const session = draft(game, team, mode);
      for (const id of ["one", "two", "three"]) {
        await confirmRepair(fix, guild, "draft", "pick", { player: id });
      }
      const turn = session.turn!;
      assert(session.finishedPicking, "Original draft completed");
      for (const id of ["late1", "late2"]) {
        const late = player(id);
        game.teams.UNDECIDED.push(late);
        game.addLateSignup(id);
        await session.registerLateSignup(late);
      }
      assert(!session.finishedPicking, "Even late pool reopens the draft");
      assertEqual(session.turn, turn);
      session.turn = turn === "RED" ? "BLUE" : "RED";
      await confirmRepair(fix, guild, "draft", "set-turn", { team: turn });
      assertEqual(session.turn, turn);
      await confirmRepair(fix, guild, "teams", "resume");
      await confirmRepair(fix, guild, "draft", "pick", { player: "late1" });
      await captainPick(
        team,
        channel,
        session.turn === "RED" ? "red" : "blue",
        "late2"
      );
      assert(
        session.finishedPicking,
        "Normal captain completes repaired draft"
      );
      await confirmRepair(fix, guild, "teams", "finalise");
      assertEqual(game.teams.RED.length, 4);
      assertEqual(game.teams.BLUE.length, 4);
      assertEqual(game.teams.UNDECIDED.length, 0);
      assertEqual(
        new Set(game.getPlayers().map((p) => p.discordSnowflake)).size,
        8
      );
      assert(game.hasFinalizedPlayableTeams(), "Repaired late roster playable");
    }));
}

const longRoster = (count: number, underscores = true) =>
  Array.from({ length: count }, (_, i) => ({
    ...player(`player${i}`),
    ignUsed: `${underscores ? "______________" : "ABCDEFGHIJKLMN"}${String(i).padStart(2, "0")}`,
    elo: 800 + (i % 8) * 100,
  }));

for (const mode of ["draft", "snake"] as const) {
  test(`${mode} serializes complete realistic drafts and picks last players without changing roster`, () =>
    fixture(async ({ game, team, channel }) => {
      for (const count of [2, 8, 16, 20, 24, 30, 32, 40, 50, 60]) {
        game.teams.UNDECIDED = longRoster(count - 2, count !== 30);
        const original = game
          .getPlayers()
          .map((p) => p.discordSnowflake)
          .sort();
        const session = new DraftTeamPickingSession(mode);
        let initial: any;
        let latest: any;
        const serialize = (payload: any) => {
          if (!payload?.embeds) return;
          latest = { embeds: payload.embeds.map((e: any) => e.toJSON()) };
          for (const field of latest.embeds[0].fields)
            assert(field.value.length <= 1024, "Every field fits Discord");
          initial ??= latest;
        };
        channel.send = async (payload: any) => {
          serialize(payload);
          return {
            id: "draft-message",
            edit: async (p: any) => serialize(p),
            delete: async () => {},
          };
        };
        team.teamPickingSession = session;
        try {
          await session.initialize({
            editReply: async () => {
              assert(initial, "Initial embed is published before success");
            },
          } as any);
          assertEqual(session.proposedTeams.UNDECIDED.length, count - 2);
          assertEqual(
            game
              .getPlayers()
              .map((p) => p.discordSnowflake)
              .sort()
              .join(","),
            original.join(",")
          );
          const poolFields = initial.embeds[0].fields.filter((f: any) =>
            f.name.includes("Up for Grabs")
          );
          assert(
            initial.embeds[0].fields[0].value.startsWith("**"),
            "Captain is prominent"
          );
          const parsed = parseTeams(initial);
          assertEqual(
            parsed.names.UNDECIDED.join(","),
            game.teams.UNDECIDED.map((p) => p.ignUsed).join(",")
          );
          assertEqual(parsed.captains.RED, "red");
          assertEqual(parsed.captains.BLUE, "blue");
          assert(
            !poolFields.some((f: any) => f.value.includes("...")),
            "No eligible player omitted"
          );
          assert(
            initial.embeds[0].fields.reduce(
              (total: number, f: any) => total + f.name.length + f.value.length,
              initial.embeds[0].title.length +
                initial.embeds[0].footer.text.length
            ) <= 6000,
            "Aggregate embed fits"
          );
          if (count === 60) {
            assert(poolFields.length > 1, "Large pool spans fields");
            const missingPart = {
              embeds: [
                {
                  ...initial.embeds[0],
                  fields: initial.embeds[0].fields.filter(
                    (f: any) => f !== poolFields.at(-1)
                  ),
                },
              ],
            };
            rejects(() => parseTeams(missingPart), "missing");
            const duplicate = {
              embeds: [
                {
                  ...initial.embeds[0],
                  fields: [...initial.embeds[0].fields, poolFields[0]],
                },
              ],
            };
            rejects(() => parseTeams(duplicate), "duplicated");
            const reversed = {
              embeds: [
                {
                  ...initial.embeds[0],
                  fields: [...initial.embeds[0].fields].reverse(),
                },
              ],
            };
            rejects(() => parseTeams(reversed), "ambiguous");
            const last = game.teams.UNDECIDED.at(-1)!;
            const captain = () =>
              session.turn === "RED"
                ? session.redCaptain!
                : session.blueCaptain!;
            await session.handleMessage({
              author: { id: captain().discordSnowflake, bot: false },
              channel,
              content: last.ignUsed,
              mentions: { users: new Map() },
              delete: async () => {},
            } as any);
            assert(
              !session.proposedTeams.UNDECIDED.includes(last),
              "Last IGN selectable"
            );
            const mentioned = session.proposedTeams.UNDECIDED.at(-1)!;
            await session.handleMessage({
              author: { id: captain().discordSnowflake, bot: false },
              channel,
              content: `<@${mentioned.discordSnowflake}>`,
              mentions: {
                users: new Map([
                  [
                    mentioned.discordSnowflake,
                    { id: mentioned.discordSnowflake },
                  ],
                ]),
              },
              delete: async () => {},
            } as any);
            assert(
              !session.proposedTeams.UNDECIDED.includes(mentioned),
              "Last mention selectable"
            );
            const automatic = session.proposedTeams.UNDECIDED.at(-1)!;
            const random = Math.random;
            try {
              Math.random = () => 0.999999;
              await (session as any).executeAutoPick(session.turn);
            } finally {
              Math.random = random;
            }
            assert(
              !session.proposedTeams.UNDECIDED.includes(automatic),
              "Auto-pick includes last eligible player"
            );
            while (!session.finishedPicking) {
              await session.repairPick(
                game,
                session.proposedTeams.UNDECIDED[0].discordSnowflake
              );
            }
            const parsed = parseTeams(latest);
            assertEqual(
              parsed.names.RED.length + parsed.names.BLUE.length,
              count
            );
            const proposed = session.proposedTeams;
            session.commitCompletedDraft(game);
            assertEqual(
              game.teams.RED.map((p) => p.discordSnowflake).join(","),
              proposed.RED.map((p) => p.discordSnowflake).join(",")
            );
            assertEqual(
              game
                .getPlayers()
                .map((p) => p.discordSnowflake)
                .sort()
                .join(","),
              original.join(",")
            );
            // Restore the captain-only fixture for subsequent boundary cases.
            game.teams.RED = [session.redCaptain!];
            game.teams.BLUE = [session.blueCaptain!];
            game.changeHowTeamsDecided(null);
          }
        } finally {
          session.invalidateForRepair();
          team.teamPickingSession = undefined;
        }
      }
    }));
}

test("draft initialization failure cancels the incomplete session but optional delivery failure does not", () =>
  fixture(async ({ game, team, channel, guild }) => {
    const roster = game.getPlayers().slice();
    const captains = [
      game.getCaptainOfTeam("RED"),
      game.getCaptainOfTeam("BLUE"),
    ];
    const roles = Object.setPrototypeOf(
      {
        cache: new Map([[PermissionsUtil.config.roles.organiserRole, true]]),
        add: async () => {},
        remove: async () => {},
      },
      GuildMemberRoleManager.prototype
    );
    const member = { roles };
    guild.members.fetch = async () => member;
    const originalGetMember = DiscordUtil.getGuildMember;
    const originalCleanup = DiscordUtil.cleanUpAllChannelMessages;
    DiscordUtil.getGuildMember = () => member as any;
    DiscordUtil.cleanUpAllChannelMessages = async () => {};
    const generate = () =>
      createChatInputInteraction("organiser", {
        guild,
        member,
        subcommand: "generate",
        strings: { method: "draft" },
      });
    const replies = (interaction: ReturnType<typeof generate>) =>
      interaction.replies
        .map((reply) => reply.payload?.content ?? "")
        .join("\n");
    const assertRoster = () => {
      assert(
        game.getPlayers().length === roster.length &&
          roster.every((p) => game.getPlayers().includes(p)),
        "Original roster remains intact"
      );
      assertEqual(game.getCaptainOfTeam("RED"), captains[0]);
      assertEqual(game.getCaptainOfTeam("BLUE"), captains[1]);
    };
    const normalSend = channel.send;
    try {
      channel.send = async (payload: any) => {
        if (payload?.embeds)
          throw Object.assign(new Error("Missing permissions"), {
            code: 50013,
          });
        return normalSend(payload);
      };
      const failed = generate();
      await team.execute(failed);
      assert(
        failed.deferred && /operation failed/i.test(replies(failed)),
        "Organiser receives accurate failure after acknowledgement"
      );
      assert(
        !/started|in progress/i.test(replies(failed)),
        "No false successful start"
      );
      assertEqual(team.teamPickingSession, undefined);
      assertRoster();

      let entered!: () => void;
      let release!: () => void;
      const publishing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      let essentialSends = 0;
      channel.send = async (payload: any) => {
        if (typeof payload === "string")
          throw new Error("Optional notification failed");
        payload.embeds[0].toJSON();
        essentialSends++;
        entered();
        await pending;
        return normalSend(payload);
      };
      const retry = generate();
      const starting = team.execute(retry);
      await publishing;
      const duplicate = generate();
      const competing = team.execute(duplicate);
      assert(
        retry.deferred && !replies(retry),
        "No success while initial publication is pending"
      );
      release();
      await Promise.all([starting, competing]);
      const session = team.teamPickingSession as DraftTeamPickingSession;
      assert(
        session.inspectRepairProgress().autoTimer,
        "Retry starts a live turn despite optional failures"
      );
      assert(/in progress/i.test(replies(retry)), "Success after publication");
      assert(
        /already in process/i.test(replies(duplicate)),
        "Competing start rejected"
      );
      assertEqual(essentialSends, 1);
      assertRoster();

      session.invalidateForRepair();
      await team.resetTeamPickingSession();
      const expired = generate();
      expired.editReply = async () => {
        throw Object.assign(new Error("Expired"), { code: 10062 });
      };
      await team.execute(expired);
      assert(
        team.isTeamPickingSessionActive(),
        "Expired success response does not cancel live draft"
      );
      assertRoster();
    } finally {
      DiscordUtil.getGuildMember = originalGetMember;
      DiscordUtil.cleanUpAllChannelMessages = originalCleanup;
    }
  }));

test("large late signup lists serialize and reject incomplete registration and draft recovery evidence", () =>
  fixture(async ({ game, team, channel }) => {
    const session = new DraftTeamPickingSession("snake");
    team.teamPickingSession = session;
    const late = longRoster(54);
    let latest: any;
    channel.send = async (payload: any) => {
      if (payload?.embeds)
        latest = { embeds: payload.embeds.map((e: any) => e.toJSON()) };
      return {
        id: "draft-message",
        edit: async (p: any) => {
          latest = { embeds: p.embeds.map((e: any) => e.toJSON()) };
        },
        delete: async () => {},
      };
    };
    const registration = async () => {
      let evidence: any;
      await new RegisteredCommand().execute({
        reply: async (p: any) => {
          evidence = { embeds: p.embeds.map((e: any) => e.toJSON()) };
        },
      } as any);
      return evidence;
    };
    await session.initialize({ editReply: async () => {} } as any);
    for (const p of late) {
      game.teams.UNDECIDED.push(p);
      game.lateSignups.add(p.discordSnowflake);
      await session.registerLateSignup(p);
      if (session.lateSignups.length === 40) {
        const parsed = parseRegistration(await registration());
        assertEqual(parsed.names.length, 46);
        assertEqual(
          parsed.late.join(","),
          late
            .slice(0, 40)
            .map((p) => p.ignUsed)
            .join(",")
        );
      }
    }
    assertEqual(session.lateSignups.length, late.length);
    const fields = latest.embeds[0].fields.filter((f: any) =>
      f.name.includes("Late Signups")
    );
    assert(fields.length > 1, "Late draft display spans fields");
    assertEqual(
      fields
        .flatMap((f: any) =>
          f.value.split("\n").map((v: string) => v.replace(/\\_/g, "_"))
        )
        .join(","),
      late.map((p) => p.ignUsed).join(",")
    );
    parseTeams(latest);
    const missingPart = {
      embeds: [
        {
          ...latest.embeds[0],
          fields: latest.embeds[0].fields.filter(
            (f: any) => f !== fields.at(-1)
          ),
        },
      ],
    };
    rejects(() => parseTeams(missingPart), "missing");
    const complete = await registration();
    assertEqual(parseRegistration(complete).late.length, 54);
    const incomplete = await registration();
    const field = incomplete.embeds[0].fields.find((f: any) =>
      f.name.includes("Late Signups")
    );
    field.value = field.value
      .split("\n")
      .filter((_: string, index: number) => index !== 1)
      .join("\n");
    rejects(() => parseRegistration(incomplete), "truncated");
    assertEqual(game.getPlayers().length, 60);
  }));

test("roster field and message limits preserve complete entries at boundaries", () => {
  const full = addPlayerListFields(new EmbedBuilder().setTitle("Test"), [
    { name: "Players", entries: ["a".repeat(512), "b".repeat(511)] },
  ]);
  assertEqual(full.toJSON().fields![0].value.length, 1024);
  const split = addPlayerListFields(new EmbedBuilder().setTitle("Test"), [
    { name: "Players", entries: ["a".repeat(512), "b".repeat(512)] },
  ]).toJSON().fields!;
  assertEqual(split.length, 2);
  assertEqual(split.map((f) => f.value).join("\n").length, 1025);
  const fenced = addPlayerListFields(new EmbedBuilder(), [
    { name: "Players", entries: ["a".repeat(1016)], codeBlock: true },
  ]);
  assertEqual(fenced.toJSON().fields![0].value.length, 1024);
  const base = () =>
    new EmbedBuilder()
      .setTitle("T")
      .setDescription("x".repeat(4096))
      .addFields({ name: "A", value: "a".repeat(1024) });
  const exact = addPlayerListFields(
    base(),
    [{ name: "B", entries: ["b".repeat(877)] }],
    true
  );
  assertEqual(exact.length, 6000);
  exact.toJSON();
  rejects(
    () =>
      addPlayerListFields(
        base(),
        [{ name: "B", entries: ["b".repeat(878)] }],
        true
      ),
    "Discord limits"
  );
});

test("large generated and current-team previews serialize with complete captain-first entries", () =>
  fixture(({ game, team }) => {
    game.teams.UNDECIDED = [];
    game.teams.RED.push(...longRoster(39));
    game.teams.BLUE.push(
      ...longRoster(39, false).map((p) => ({
        ...p,
        discordSnowflake: "blue-" + p.discordSnowflake,
      }))
    );
    // Captains may not be the first players after a shuffle.
    for (const side of ["RED", "BLUE"] as const) {
      const captain = game.teams[side].shift()!;
      game.teams[side].push(captain);
    }
    const originalOrder = game
      .getPlayers()
      .map((player) => player.discordSnowflake)
      .join(",");
    for (const mode of ["random", "elo", "balance"] as const) {
      const embed = new RandomTeamPickingSession(mode)
        .createTeamGenerateEmbed(game)
        .embeds[0].toJSON();
      assert(
        embed.fields!.every((field) => field.value.length <= 1024),
        "Generated fields fit"
      );
      assert(
        !embed.fields!.some((field) => field.value.includes("...")),
        "Generated list complete"
      );
      assertEqual(
        embed.fields!.filter((field) => field.value.startsWith("**")).length,
        2
      );
      const all = embed.fields!.map((field) => field.value).join("\n");
      for (const p of game.getPlayers())
        assert(
          all.includes(escapeIgn(p.ignUsed!)),
          "Generated preview includes " + p.ignUsed
        );
    }
    const view = team.createTeamViewEmbed(game).embeds[0].toJSON();
    assert(
      view.fields!.every((field) => field.value.length <= 1024),
      "Team view fits"
    );
    for (const p of game.getPlayers())
      assert(
        view.fields!.some((field) =>
          field.value.includes(escapeIgn(p.ignUsed!))
        ),
        "Team view includes " + p.ignUsed
      );
    assertEqual(
      game
        .getPlayers()
        .map((player) => player.discordSnowflake)
        .join(","),
      originalOrder
    );
    assertEqual(game.teams.RED.length, 40);
    assertEqual(game.teams.BLUE.length, 40);
  }));

test("60-player recovery preview displays all roster and vote evidence", () => {
  const players = longRoster(60);
  const teams = {
    RED: players.slice(0, 30),
    BLUE: players.slice(30),
    UNDECIDED: [],
  };
  teams.RED[0].captain = true;
  teams.BLUE[0].captain = true;
  const votes = (["RED", "BLUE"] as const).flatMap((team) =>
    teams[team].map((p, i) => ({
      team,
      voterId: p.discordSnowflake,
      targetId: teams[team][i === 1 ? 2 : 1].discordSnowflake,
      sourceMessageId: p.discordSnowflake,
    }))
  );
  const result = {
    teams,
    mvpVotes: votes,
    lateSignups: [],
    sourceSummary: ["Verified messages"],
    warnings: ["Review evidence"],
    startTime: new Date(),
    organiser: "Organiser",
    host: "Host",
    map: "DUELSTAL",
    bannedClasses: [],
    modifiers: [],
    doubleElo: false,
    relaxed: false,
    phase: "started",
    teamsDecidedBy: "RANDOMISED",
    seasonNumber: 1,
  };
  const command = new RecoverGameCommand({} as any);
  const preview = (command as any).previewEmbed(result) as EmbedBuilder;
  const fields = preview.toJSON().fields!;
  assert(preview.length <= 6000, "Combined recovery embed fits");
  assert(
    fields.every((f) => f.value.length <= 1024),
    "Recovery fields fit"
  );
  for (const side of ["RED", "BLUE"] as const) {
    const rosterFields = fields.filter((f) =>
      f.name.startsWith(side === "RED" ? "🔴 Red (" : "🔵 Blue (")
    );
    const rosterText = rosterFields
      .map((f) => f.value)
      .join("\n")
      .replace(/\\_/g, "_");
    for (const p of teams[side])
      assert(
        rosterText.includes(p.ignUsed!),
        "Recovery roster includes " + p.ignUsed
      );
    const voteText = fields
      .filter((f) =>
        f.name.startsWith(
          side === "RED" ? "🔴 Verified MVP" : "🔵 Verified MVP"
        )
      )
      .map((f) => f.value)
      .join("\n")
      .replace(/\\_/g, "_");
    for (const p of teams[side])
      assert(
        voteText.includes(p.ignUsed! + " →"),
        "Recovery vote includes " + p.ignUsed
      );
  }
});

test("ordinary draft with only two captains reaches a confirmable proposal", () =>
  fixture(async ({ game, team, fix, guild }) => {
    game.teams.UNDECIDED = [];
    const session = new DraftTeamPickingSession("draft");
    team.teamPickingSession = session;
    await session.initialize({ editReply: async () => {} } as any);
    assert(session.finishedPicking, "There are no undecided players to pick");
    assert(!session.inspectRepairProgress().autoTimer, "No empty-pool timer");
    await confirmRepair(fix, guild, "teams", "finalise");
    assert(
      game.hasFinalizedPlayableTeams(),
      "Two populated teams are playable"
    );
    assertEqual(game.getPlayers().length, 2);
  }));
