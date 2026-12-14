import { test } from "../framework/test";
import { assert } from "../framework/assert";
import {
  createChatInputInteraction,
  createControlInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import GameCommand, {
  movePlayersToTeamPickingAfterGameEnd,
} from "../../src/commands/GameCommand";
import AnnouncementCommand from "../../src/commands/AnnouncementCommand";
import RegisterCommand from "../../src/commands/RegisterCommand";
import UnregisterCommand from "../../src/commands/UnregisterCommand";
import TeamCommand from "../../src/commands/TeamCommand";
import { GameInstance } from "../../src/database/GameInstance";
import { Channels } from "../../src/Channels";
import {
  GAME_END_ROUTE,
  GAME_FINALISE_ROUTE,
} from "../../src/commands/NormalGameResultControls";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import { applyRepair } from "../../src/logic/GameRepair";
import { ConfigManager } from "../../src/ConfigManager";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import { MojangAPI } from "../../src/api/MojangAPI";
import { prismaClient } from "../../src/database/prismaClient";

function player(id: string) {
  return {
    discordSnowflake: id,
    ignUsed: id,
    latestIGN: id,
    playerId: `db-${id}`,
    primaryMinecraftAccount: `uuid-${id}`,
    minecraftAccounts: [id],
    elo: 1000,
    captain: false,
  } as any;
}

function replyText(interaction: { replies: any[] }): string {
  const payload = interaction.replies.at(-1)?.payload;
  return String(typeof payload === "string" ? payload : payload?.content);
}

async function gameEndInteraction() {
  const config = ConfigManager.getConfig();
  const guild = new FakeGuild() as any;
  const organiser = new FakeGuildMember("lifecycle-organiser");
  await organiser.roles.add(config.roles.organiserRole);
  guild.addMember(organiser);
  const interaction = createChatInputInteraction(organiser.id, {
    guild,
    member: organiser as any,
    subcommand: "end",
  });
  return { guild, interaction };
}

test("Game start sends concise rating notices to all three player channels", async () => {
  const game = GameInstance.getInstance();
  const originalSend = DiscordUtil.sendMessage;
  const originalMove = DiscordUtil.moveToVC;
  const originalAssign = DiscordUtil.assignRole;
  const sent: { channel: string; content: string }[] = [];
  (DiscordUtil as any).sendMessage = async (
    channel: string,
    content: string
  ) => {
    sent.push({ channel, content });
  };
  (DiscordUtil as any).moveToVC = async () => {};
  (DiscordUtil as any).assignRole = async () => {};
  try {
    const cases = [
      {
        count: 16,
        organiser: false,
        relaxed: false,
        notice: "⚠️ Not enough players for Elo this game (16/20).",
      },
      {
        count: 20,
        organiser: true,
        relaxed: false,
        notice: "This is a **No Elo game**.",
      },
      {
        count: 20,
        organiser: false,
        relaxed: true,
        notice: "This is a **Relaxed season game - no Elo**.",
      },
      { count: 20, organiser: false, relaxed: false, notice: null },
    ];
    for (const c of cases) {
      game.reset();
      sent.length = 0;
      game.organiserNoElo = c.organiser;
      game.isRelaxedSeason = c.relaxed;
      const guild = new FakeGuild();
      for (let i = 0; i < c.count; i++) {
        const id = String(1000 + i);
        guild.addMember(new FakeGuildMember(id));
        game.teams[i % 2 ? "RED" : "BLUE"].push(player(id));
      }
      await (new GameCommand() as any).runGameStartWorkflow(
        guild,
        undefined,
        game
      );
      assert(game.noElo === !!c.notice, "Effective Elo status unchanged");
      const notices = sent.filter((m) =>
        /Not enough players for Elo|No Elo game|Relaxed season game/.test(
          m.content
        )
      );
      assert(
        notices.length === (c.notice ? 3 : 0),
        "Correct number of rating notices"
      );
      if (c.notice) {
        for (const channel of ["gameFeed", "redTeamChat", "blueTeamChat"]) {
          assert(
            notices.some(
              (m) => m.channel === channel && m.content === c.notice
            ),
            `Rating notice in ${channel}`
          );
        }
      }
      assert(
        sent.some(
          (m) =>
            m.channel === "redTeamChat" &&
            m.content.startsWith("🔴 Welcome to the Red Team!")
        ),
        "Red welcome"
      );
      assert(
        sent.some(
          (m) =>
            m.channel === "blueTeamChat" &&
            m.content.startsWith("🔵 Welcome to the Blue Team!")
        ),
        "Blue welcome"
      );
    }
  } finally {
    DiscordUtil.sendMessage = originalSend;
    DiscordUtil.moveToVC = originalMove;
    DiscordUtil.assignRole = originalAssign;
    game.reset();
  }
});

test("/game end rejects every non-playable lifecycle state without side effects", async () => {
  const game = GameInstance.getInstance();
  const command = new GameCommand();
  const originalSend = DiscordUtil.sendMessage;
  let messagesSent = 0;
  (DiscordUtil as any).sendMessage = async () => {
    messagesSent++;
  };

  try {
    const cases = [
      {
        prepare: () => {},
        expected: /no game has been announced/i,
      },
      {
        prepare: () => {
          game.announced = true;
        },
        expected: /team picking is finalized/i,
      },
      {
        prepare: () => {
          game.announced = true;
          game.teamsDecidedBy = "RANDOMISED";
          game.teams.RED.push(player("red-only"));
        },
        expected: /at least one player on both/i,
      },
      ...[false, true].map((starting) => ({
        prepare: () => {
          game.announced = true;
          game.teamsDecidedBy = "RANDOMISED";
          game.teams.RED.push(player("red"));
          game.teams.BLUE.push(player("blue"));
          if (starting) game.tryBeginGameStart();
        },
        expected: /has not started/i,
      })),
      {
        prepare: () => {
          game.announced = true;
          game.isFinished = true;
        },
        expected: /already ended/i,
      },
      {
        prepare: () => {
          game.announced = true;
          game.isRestarting = true;
        },
        expected: /shutdown is already in progress/i,
      },
    ];

    for (const lifecycleCase of cases) {
      game.reset();
      lifecycleCase.prepare();
      const before = JSON.stringify({
        announced: game.announced,
        isFinished: game.isFinished,
        endTime: game.endTime,
        isRestarting: game.isRestarting,
        teamsDecidedBy: game.teamsDecidedBy,
        red: game.teams.RED.map((p) => p.discordSnowflake),
        blue: game.teams.BLUE.map((p) => p.discordSnowflake),
      });
      const { interaction } = await gameEndInteraction();

      await command.execute(interaction);

      assert(
        lifecycleCase.expected.test(replyText(interaction)),
        `Expected actionable rejection matching ${lifecycleCase.expected}`
      );
      assert(
        JSON.stringify({
          announced: game.announced,
          isFinished: game.isFinished,
          endTime: game.endTime,
          isRestarting: game.isRestarting,
          teamsDecidedBy: game.teamsDecidedBy,
          red: game.teams.RED.map((p) => p.discordSnowflake),
          blue: game.teams.BLUE.map((p) => p.discordSnowflake),
        }) === before,
        "Rejected /game end must leave lifecycle state untouched"
      );
    }
    assert(messagesSent === 0, "Rejected /game end must not send MVP messages");
  } finally {
    (DiscordUtil as any).sendMessage = originalSend;
    game.reset();
  }
});

test("/game end accepts a started game with finalized populated RED and BLUE teams", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  game.announced = true;
  game.teamsDecidedBy = "RANDOMISED";
  game.teams.RED.push(player("red"));
  game.teams.BLUE.push(player("blue"));
  game.tryBeginGameStart();
  game.completeGameStart();

  const originalSend = DiscordUtil.sendMessage;
  (DiscordUtil as any).sendMessage = async () => {};
  try {
    const { interaction } = await gameEndInteraction();
    await new GameCommand().execute(interaction);
    assert(game.isFinished === true, "Playable finalized game should end");
    assert(
      /moving players back/i.test(replyText(interaction)),
      "Valid end should begin the normal MVP flow"
    );
  } finally {
    (DiscordUtil as any).sendMessage = originalSend;
    game.reset();
  }
});

test("/game end succeeds after restoring the missing selection marker on a started match", async () => {
  const game = GameInstance.getInstance();
  const oldTeam = TeamCommand.instance;
  const team = new TeamCommand();
  game.reset();
  game.announced = true;
  game.gameId = game.getLifecycleToken();
  for (let i = 0; i < 12; i++) {
    game.teams.RED.push(player("red-" + i));
    game.teams.BLUE.push(player("blue-" + i));
  }
  game.teams.UNDECIDED.push(player("spare"));
  game.tryBeginGameStart();
  game.completeGameStart();
  const originalSend = DiscordUtil.sendMessage;
  (DiscordUtil as any).sendMessage = async () => {};
  try {
    const command = new GameCommand();
    const rejected = await gameEndInteraction();
    await command.execute(rejected.interaction);
    assert(
      /team picking is finalized/i.test(replyText(rejected.interaction)),
      "Initial end blocked"
    );
    assert(!game.isFinished, "Rejected end leaves the game running");
    applyRepair(game, team, { kind: "finalise", method: "SNAKE_DRAFT" });
    const accepted = await gameEndInteraction();
    await command.execute(accepted.interaction);
    assert(game.isFinished === true, "Repaired match ends normally");
    assert(
      /moving players back/i.test(replyText(accepted.interaction)),
      "Normal MVP flow begins"
    );
    assert(
      game.teams.RED.length === 12 &&
        game.teams.BLUE.length === 12 &&
        game.teams.UNDECIDED.length === 1,
      "Original roster retained"
    );
  } finally {
    DiscordUtil.sendMessage = originalSend;
    TeamCommand.instance = oldTeam;
    game.reset();
  }
});

test("/game end succeeds after state-only start without running Discord start operations", async () => {
  const game = GameInstance.getInstance();
  const oldTeam = TeamCommand.instance;
  const team = new TeamCommand();
  game.reset();
  game.announced = true;
  game.gameId = game.getLifecycleToken();
  game.teams.RED.push(player("red"));
  game.teams.BLUE.push(player("blue"));
  game.teams.UNDECIDED.push(player("spare"));
  const originalSend = DiscordUtil.sendMessage;
  const originalMove = DiscordUtil.moveToVC;
  const originalAssign = DiscordUtil.assignRole;
  let startOperations = 0;
  (DiscordUtil as any).sendMessage = async () => {
    startOperations++;
  };
  (DiscordUtil as any).moveToVC = async () => {
    startOperations++;
  };
  (DiscordUtil as any).assignRole = async () => {
    startOperations++;
  };
  try {
    applyRepair(game, team, { kind: "start", method: "DRAFT" });
    assert(
      startOperations === 0,
      "State repair performs no Discord operations"
    );
    const { interaction } = await gameEndInteraction();
    await new GameCommand().execute(interaction);
    assert(game.isFinished === true, "State-only start permits normal end");
    assert(
      /moving players back/i.test(replyText(interaction)),
      "Normal MVP flow begins"
    );
    assert(game.noElo, "Minimum attendance enforced");
  } finally {
    DiscordUtil.sendMessage = originalSend;
    DiscordUtil.moveToVC = originalMove;
    DiscordUtil.assignRole = originalAssign;
    TeamCommand.instance = oldTeam;
    game.reset();
  }
});

function deferredEndTest() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function addEndVoiceGroup(
  guild: FakeGuild,
  team: "BLUE" | "RED",
  size: number
) {
  const config = ConfigManager.getConfig();
  const id =
    team === "BLUE" ? config.channels.blueTeamVC : config.channels.redTeamVC;
  const members = Array.from({ length: size }, (_, index) => {
    const member = new FakeGuildMember(team + index);
    member.voice.channelId = id;
    guild.addMember(member);
    return member;
  });
  const channel = {
    id,
    name: team,
    isVoiceBased: () => true,
    members: new Map(members.map((member) => [member.id, member])),
  };
  guild.addChannel(channel as any);
  return { members, channel };
}

test("End voice movement keeps source groups together and skips changed or duplicate members", async () => {
  const guild = new FakeGuild();
  const blue = addEndVoiceGroup(guild, "BLUE", 5);
  const red = addEndVoiceGroup(guild, "RED", 3);
  const calls: string[] = [];
  for (const member of [...blue.members, ...red.members]) {
    const original = member.voice.setChannel;
    member.voice.setChannel = async (destination) => {
      calls.push(member.id);
      if (member.id === "BLUE0") {
        blue.members[1].voice.channelId = "unrelated-voice";
        blue.members[2].voice.channelId = null;
        blue.members[3].voice.channelId =
          ConfigManager.getConfig().channels.teamPickingVC;
      }
      if (member.id === "BLUE4") throw new Error("Permission denied");
      await original(destination);
    };
  }
  // Simulate a stale member reference showing up in both sources.
  red.channel.members.set(blue.members[0].id, blue.members[0]);
  await movePlayersToTeamPickingAfterGameEnd(guild as any);
  assert(
    calls.join(",") === "BLUE0,BLUE4,RED0,RED1,RED2",
    "Best effort and source ordering, changed members skipped"
  );
});

test("End movement handles empty, small and large source groups without duplicate requests", async () => {
  for (const [blueSize, redSize] of [
    [0, 0],
    [1, 0],
    [5, 5],
    [9, 11],
    [10, 10],
    [10, 11],
    [11, 15],
    [20, 20],
  ]) {
    const guild = new FakeGuild();
    const blue = addEndVoiceGroup(guild, "BLUE", blueSize);
    const red = addEndVoiceGroup(guild, "RED", redSize);
    const order: string[] = [];
    let pending = 0;
    for (const member of [...blue.members, ...red.members]) {
      const original = member.voice.setChannel;
      member.voice.setChannel = async (destination) => {
        assert(pending === 0, "No application queue backlog");
        pending++;
        order.push(member.id);
        await original(destination);
        pending--;
      };
    }
    await movePlayersToTeamPickingAfterGameEnd(guild as any);
    assert(
      order.join(",") ===
        [...blue.members, ...red.members].map((member) => member.id).join(","),
      "All source members attempted in group order"
    );
  }
});

test("Shutdown and duplicate end are blocked through voice movement and plan capture", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  game.announced = true;
  game.teamsDecidedBy = "RANDOMISED";
  game.teams.RED.push(player("red"));
  game.teams.BLUE.push(player("blue"));
  game.gameWinner = "RED";
  game.tryBeginGameStart();
  game.completeGameStart();
  const { guild, interaction } = await gameEndInteraction();
  const blue = addEndVoiceGroup(guild, "BLUE", 1);
  const movementEntered = deferredEndTest();
  const movementRelease = deferredEndTest();
  const planEntered = deferredEndTest();
  const planRelease = deferredEndTest();
  blue.members[0].voice.setChannel = async () => {
    movementEntered.release();
    await movementRelease.promise;
  };
  const config = ConfigManager.getConfig();
  guild.addChannel({
    id: config.channels.redTeamChat,
    messages: {
      fetch: async () => {
        planEntered.release();
        await planRelease.promise;
        return new Map();
      },
    },
  });
  const originalSend = DiscordUtil.sendMessage;
  const originalTeam = TeamCommand.instance;
  (DiscordUtil as any).sendMessage = async () => {};
  const command = new GameCommand();
  const makeInteraction = (subcommand: string) =>
    createChatInputInteraction(interaction.user.id, {
      guild,
      member: interaction.member,
      subcommand,
    });
  const oldFeed = Channels.gameFeed;
  Channels.gameFeed = { guild } as any;
  const resultButton = (customId: string, actor = interaction.user.id) =>
    createControlInteraction("button", customId, actor, {
      guild,
      channelId: "results",
    });
  let ending: Promise<void> | undefined;
  try {
    ending = command.handleButtonPress(
      resultButton(GAME_END_ROUTE + game.getLifecycleToken())
    );
    await movementEntered.promise;
    const duplicate = makeInteraction("end");
    await command.execute(duplicate);
    assert(
      /already in progress/i.test(replyText(duplicate)),
      "Duplicate end rejected"
    );
    const earlyShutdown = makeInteraction("shutdown");
    await command.execute(earlyShutdown);
    assert(
      /still in progress/i.test(replyText(earlyShutdown)) && !game.isRestarting,
      "Shutdown blocked while moving"
    );
    movementRelease.release();
    await planEntered.promise;
    const planShutdown = makeInteraction("shutdown");
    await command.execute(planShutdown);
    assert(
      /still in progress/i.test(replyText(planShutdown)) && !game.isRestarting,
      "Shutdown blocked during plan capture"
    );
    planRelease.release();
    await ending;
    assert(
      game.endWorkflowStatus === "idle" && game.isFinished,
      "End successfully released guard"
    );
    // Intercept the cleanup entry point; persistence and cleanup are covered by
    // the separate shutdown regression suite.
    let enteredCleanup = false;
    TeamCommand.instance = {
      runRosterOperation: async () => {
        enteredCleanup = true;
      },
    } as any;
    const review = resultButton(GAME_FINALISE_ROUTE + game.getLifecycleToken());
    await command.handleButtonPress(review);
    const confirmId = review.replies.at(-1).payload.components[0].toJSON()
      .components[0].custom_id;
    const foreign = resultButton(confirmId, "foreign");
    await command.handleButtonPress(foreign);
    assert(!enteredCleanup, "Foreign finalisation rejected");
    game.gameWinner = "BLUE";
    await command.handleButtonPress(resultButton(confirmId));
    assert(!enteredCleanup, "Changed winner invalidates finalisation review");
    const replacement = resultButton(
      GAME_FINALISE_ROUTE + game.getLifecycleToken()
    );
    await command.handleButtonPress(replacement);
    const replacementId = replacement.replies
      .at(-1)
      .payload.components[0].toJSON().components[0].custom_id;
    const finalShutdown = resultButton(replacementId);
    await command.handleButtonPress(finalShutdown);
    assert(
      enteredCleanup &&
        game.isRestarting &&
        /Game ended!/.test(replyText(finalShutdown)),
      "Normal shutdown admitted"
    );
  } finally {
    movementRelease.release();
    planRelease.release();
    await ending;
    TeamCommand.instance = originalTeam;
    Channels.gameFeed = oldFeed;
    (DiscordUtil as any).sendMessage = originalSend;
    game.reset();
  }
});

test("Failed ordinary end blocks shutdown but can be explicitly retried", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  game.announced = true;
  game.teamsDecidedBy = "RANDOMISED";
  game.teams.RED.push(player("red"));
  game.teams.BLUE.push(player("blue"));
  game.gameWinner = "RED";
  game.tryBeginGameStart();
  game.completeGameStart();
  const originalSend = DiscordUtil.sendMessage;
  const originalCalculate = game.calculateMeanEloAndExpectedScore;
  (DiscordUtil as any).sendMessage = async () => {};
  const command = new GameCommand();
  try {
    const { guild, interaction } = await gameEndInteraction();
    game.calculateMeanEloAndExpectedScore = () => {
      throw new Error("fixture");
    };
    await command.execute(interaction);
    assert(
      game.endWorkflowStatus === "failed",
      "Failed workflow is not completed"
    );
    const shutdown = createChatInputInteraction(interaction.user.id, {
      guild,
      member: interaction.member,
      subcommand: "shutdown",
    });
    await command.execute(shutdown);
    assert(
      /incomplete/i.test(replyText(shutdown)) && !game.isRestarting,
      "Failed end prevents shutdown"
    );
    game.calculateMeanEloAndExpectedScore = originalCalculate;
    const retry = await gameEndInteraction();
    await command.execute(retry.interaction);
    assert(
      (game.endWorkflowStatus as string) === "idle" && game.isFinished,
      "Retry completes end"
    );
  } finally {
    game.calculateMeanEloAndExpectedScore = originalCalculate;
    (DiscordUtil as any).sendMessage = originalSend;
    game.reset();
  }
});

test("Scenario end claims the guard before defer and preserves the deferred scenario shutdown gate", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  game.announced = true;
  game.teamsDecidedBy = "RANDOMISED";
  game.teams.RED.push(player("red"));
  game.teams.BLUE.push(player("blue"));
  game.gameWinner = "RED";
  game.tryBeginGameStart();
  game.completeGameStart();
  const originalSend = DiscordUtil.sendMessage;
  const originalEndRuntime = game.scenarios.endRuntime;
  const originalRuntimeBlock = game.scenarios.runtimeShutdownBlock;
  const originalTeam = TeamCommand.instance;
  const deferEntered = deferredEndTest();
  const deferRelease = deferredEndTest();
  let continuation: (() => Promise<void>) | undefined;
  let block: string | null = "Scenario discussion is still in progress.";
  let ending: Promise<void> | undefined;
  try {
    Object.defineProperty(game.scenarios, "hasRuntime", {
      value: true,
      configurable: true,
    });
    game.scenarios.endRuntime = async (callback) => {
      continuation = callback;
    };
    game.scenarios.runtimeShutdownBlock = () => block;
    TeamCommand.instance = {
      runRosterOperation: async (task: () => Promise<void>) => task(),
    } as any;
    (DiscordUtil as any).sendMessage = async () => {};
    const command = new GameCommand();
    const { guild, interaction } = await gameEndInteraction();
    const originalDefer = interaction.deferReply;
    (interaction as any).deferReply = async () => {
      deferEntered.release();
      await deferRelease.promise;
      return originalDefer();
    };
    const makeInteraction = (subcommand: string) =>
      createChatInputInteraction(interaction.user.id, {
        guild,
        member: interaction.member,
        subcommand,
      });
    ending = command.execute(interaction);
    await deferEntered.promise;
    assert(
      game.endWorkflowStatus === "running" && !game.isFinished,
      "Guard acquired before asynchronous scenario acknowledgement"
    );
    const duplicate = makeInteraction("end");
    await command.execute(duplicate);
    assert(
      /already in progress/i.test(replyText(duplicate)),
      "Duplicate scenario end rejected before isFinished"
    );
    const early = makeInteraction("shutdown");
    await command.execute(early);
    assert(
      /still in progress/i.test(replyText(early)),
      "Shutdown rejected during scenario end admission"
    );
    deferRelease.release();
    await ending;
    assert(
      game.isFinished && !!continuation,
      "Existing scenario continuation deferred"
    );
    const discussion = makeInteraction("shutdown");
    await command.execute(discussion);
    assert(
      /scenario discussion/i.test(replyText(discussion)) && !game.isRestarting,
      "Scenario-specific shutdown gate remains authoritative"
    );
    await continuation!();
    block = null;
    let enteredCleanup = false;
    TeamCommand.instance = {
      runRosterOperation: async () => {
        enteredCleanup = true;
      },
    } as any;
    await command.execute(makeInteraction("shutdown"));
    assert(
      enteredCleanup && game.isRestarting,
      "Scenario cleanup admitted after continuation and runtime gate"
    );
  } finally {
    deferRelease.release();
    await ending;
    delete (game.scenarios as any).hasRuntime;
    game.scenarios.endRuntime = originalEndRuntime;
    game.scenarios.runtimeShutdownBlock = originalRuntimeBlock;
    TeamCommand.instance = originalTeam;
    (DiscordUtil as any).sendMessage = originalSend;
    game.reset();
  }
});

test("Reset during a pending voice acknowledgement cannot submit another stale move", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  game.announced = true;
  game.teamsDecidedBy = "RANDOMISED";
  game.teams.RED.push(player("red"));
  game.teams.BLUE.push(player("blue"));
  game.tryBeginGameStart();
  game.completeGameStart();
  const originalSend = DiscordUtil.sendMessage;
  const entered = deferredEndTest();
  const release = deferredEndTest();
  let messages = 0;
  let secondMove = false;
  let ending: Promise<void> | undefined;
  try {
    (DiscordUtil as any).sendMessage = async () => {
      messages++;
    };
    const { guild, interaction } = await gameEndInteraction();
    const blue = addEndVoiceGroup(guild, "BLUE", 2);
    blue.members[0].voice.setChannel = async () => {
      entered.release();
      await release.promise;
    };
    blue.members[1].voice.setChannel = async () => {
      secondMove = true;
    };
    ending = new GameCommand().execute(interaction);
    await entered.promise;
    game.reset();
    const newToken = game.getLifecycleToken();
    game.endWorkflowStatus = "running";
    release.release();
    await ending;
    assert(
      !secondMove && messages === 0,
      "No additional voice moves or MVP notices after lifecycle change"
    );
    assert(
      game.getLifecycleToken() === newToken &&
        game.endWorkflowStatus === "running" &&
        !game.isFinished,
      "Old workflow cannot release or mutate new lifecycle guard"
    );
  } finally {
    release.release();
    await ending;
    (DiscordUtil as any).sendMessage = originalSend;
    game.reset();
  }
});

test("confirmed announcement transition preserves configuration and clears stale results", () => {
  const game = GameInstance.getInstance();
  game.reset();
  const startTime = new Date("2030-01-02T19:00:00Z");
  const mapVoteManager = { marker: "new-map-vote" } as any;
  const previewMessage = { id: "new-preview" } as any;
  game.startTime = startTime;
  game.settings.map = "DUELSTAL";
  game.settings.modifiers = [{ category: "Test", name: "Enabled" }];
  game.settings.organiserBannedClasses = ["ACROBAT"];
  game.organiser = "New Organiser";
  game.host = "New Host";
  game.isDoubleElo = true;
  game.mapVoteManager = mapVoteManager;
  game.announcementPreviewMessage = previewMessage;

  game.isFinished = true;
  game.isRestarting = true;
  game.gameWinner = "RED";
  game.gameId = "stale-game";
  game.endTime = new Date();
  game.teamsDecidedBy = "RANDOMISED";
  game.teams.RED.push(player("stale-red"));
  game.teams.BLUE.push(player("stale-blue"));
  game.lateSignups.add("stale-late");
  game.MVPPlayerRed = "Old MVP";
  game.mvpVotes.RED["stale-red"] = 5;
  game.blueMeanElo = 1400;

  game.beginConfirmedAnnouncement();

  assert(game.announced, "New announcement should be active");
  assert(!game.isFinished, "Stale finished flag should be cleared");
  assert(!game.isRestarting, "Stale shutdown flag should be cleared");
  assert(
    !game.gameWinner &&
      game.gameId === game.getLifecycleToken() &&
      game.gameId !== "stale-game" &&
      !game.endTime,
    "Old result should clear and new match must receive a distinct durable ID"
  );
  assert(game.getPlayers().length === 0, "Old players should clear");
  assert(game.teamsDecidedBy === null, "Old team finalization should clear");
  assert(game.lateSignups.size === 0, "Old late signups should clear");
  assert(
    game.mvpVotes.RED["stale-red"] === undefined,
    "Old MVP votes should clear"
  );
  assert(game.blueMeanElo === undefined, "Old Elo results should clear");
  assert(game.startTime === startTime, "Prepared start time should remain");
  assert(game.settings.map === "DUELSTAL", "Prepared map should remain");
  assert(
    game.settings.modifiers.length === 1,
    "Prepared modifiers should remain"
  );
  assert(
    game.settings.organiserBannedClasses[0] === "ACROBAT",
    "Prepared organiser bans should remain"
  );
  assert(
    game.organiser === "New Organiser" && game.host === "New Host",
    "Prepared staff should remain"
  );
  assert(game.isDoubleElo, "Prepared double-Elo selection should remain");
  assert(
    game.mapVoteManager === mapVoteManager,
    "Prepared vote manager should remain"
  );
  assert(
    game.announcementPreviewMessage === previewMessage,
    "Prepared messages should remain"
  );
  game.reset();
});

test("stale announcement Cancel button is rejected after teams finalize", async () => {
  const game = GameInstance.getInstance();
  const command = new AnnouncementCommand();
  const guild = new FakeGuild() as any;
  const organiser = new FakeGuildMember("cancel-org");
  await organiser.roles.add(ConfigManager.getConfig().roles.organiserRole);
  guild.addMember(organiser);
  const originalCancel = CurrentGameManager.cancelCurrentGame;
  let cancellations = 0;
  (CurrentGameManager as any).cancelCurrentGame = async () => {
    cancellations++;
    game.reset();
    return true;
  };

  const pressCancel = async () => {
    let response = "";
    await command.handleButtonPress({
      customId: "announcement-cancel",
      message: game.announcementPreviewMessage,
      user: { id: organiser.id },
      guild,
      deferReply: async () => {},
      editReply: async (value: any) => {
        response = String(value?.content ?? value);
      },
    } as any);
    return response;
  };

  try {
    game.reset();
    game.announced = true;
    game.announcementPreviewMessage = { id: "preview-one" } as any;
    assert(
      /cancelled announcement/i.test(await pressCancel()),
      "Cancel should work before finalization"
    );
    assert(
      cancellations === 1,
      "Pre-finalization Cancel should reset the game"
    );

    game.announced = true;
    game.announcementPreviewMessage = { id: "preview-two" } as any;
    game.settings.map = "DUELSTAL";
    game.teamsDecidedBy = "RANDOMISED";
    game.teams.RED.push(player("red"));
    game.teams.BLUE.push(player("blue"));
    const response = await pressCancel();
    assert(
      /can no longer be cancelled/i.test(response),
      "Stale Cancel should explain the rejection"
    );
    assert(
      cancellations === 1,
      "Stale Cancel must not invoke game cancellation"
    );
    assert(
      game.getPlayers().length === 2,
      "Stale Cancel must not reset players"
    );
    assert(
      game.settings.map === "DUELSTAL",
      "Stale Cancel must not reset settings"
    );
  } finally {
    (CurrentGameManager as any).cancelCurrentGame = originalCancel;
    game.reset();
  }
});

test("Cancellation waits for the roster lock, rejects duplicate requests and preserves played results", async () => {
  const game = GameInstance.getInstance();
  const previousTeam = TeamCommand.instance;
  const teamCommand = new TeamCommand();
  const guild = new FakeGuild() as any;
  const originalClean = DiscordUtil.cleanUpAllChannelMessages;
  DiscordUtil.cleanUpAllChannelMessages = async () => {};
  let release!: () => void;
  let entered!: () => void;
  const enteredLock = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const pendingIO = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    game.reset();
    game.beginConfirmedAnnouncement();
    const token = game.getLifecycleToken();
    const registration = teamCommand.runRosterOperation(async () => {
      entered();
      await pendingIO;
      game.teams.UNDECIDED.push(player("queued-registration"));
    });
    await enteredLock;
    const first = CurrentGameManager.cancelCurrentGame(guild, token);
    const second = CurrentGameManager.cancelCurrentGame(guild, token);
    assert(
      game.getLifecycleToken() === token,
      "cancellation cannot reset a pending roster operation"
    );
    release();
    await registration;
    assert(await first, "first cancellation succeeds after roster operation");
    assert(!(await second), "duplicate cancellation is obsolete");
    assert(
      game.getPlayers().length === 0,
      "registration cannot survive the reset"
    );
    game.beginConfirmedAnnouncement();
    game.teamsDecidedBy = "RANDOMISED";
    game.teams.RED.push(player("red"));
    game.teams.BLUE.push(player("blue"));
    assert(
      await CurrentGameManager.cancelCurrentGame(guild),
      "finalised but unplayed game can be explicitly cancelled"
    );
    game.beginConfirmedAnnouncement();
    game.teamsDecidedBy = "RANDOMISED";
    game.teams.RED.push(player("red"));
    game.teams.BLUE.push(player("blue"));
    game.tryBeginGameStart();
    game.completeGameStart();
    assert(
      !(await CurrentGameManager.cancelCurrentGame(guild)),
      "started match cannot be discarded"
    );
    game.isFinished = true;
    game.gameWinner = "RED";
    assert(
      !(await CurrentGameManager.cancelCurrentGame(guild)),
      "completed match cannot be discarded"
    );
    assert(
      game.gameWinner === "RED" && game.getPlayers().length === 2,
      "result and roster retained"
    );
  } finally {
    release();
    game.reset();
    TeamCommand.instance = previousTeam;
    DiscordUtil.cleanUpAllChannelMessages = originalClean;
  }
});

test("accidental game end cannot poison registration after a new announcement", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  const { interaction: accidentalEnd } = await gameEndInteraction();
  await new GameCommand().execute(accidentalEnd);
  assert(
    !game.isFinished,
    "Accidental end must not mark an unannounced game finished"
  );

  game.isFinished = true;
  game.gameWinner = "BLUE";
  game.MVPPlayerBlue = "Stale MVP";
  game.blueMeanElo = 1500;
  game.startTime = new Date(Date.now() + 60 * 60 * 1000);
  game.settings.map = "DUELSTAL";
  game.beginConfirmedAnnouncement();
  assert(
    !game.gameWinner && !game.MVPPlayerBlue,
    "New announcement should clear stale results"
  );

  const config = ConfigManager.getConfig();
  const guild = new FakeGuild() as any;
  const member = new FakeGuildMember("registration-player");
  guild.addMember(member);
  const teamCommand = new TeamCommand();
  const originalByDiscord = (prismaClient as any).player.byDiscordSnowflake;
  const originalFindFirst = (prismaClient as any).playerPunishment.findFirst;
  const originalFindMany = (prismaClient as any).playerPunishment.findMany;
  const originalUpdateMany = (prismaClient as any).playerPunishment.updateMany;
  const originalUsernameToUuid = MojangAPI.usernameToUUID;
  const originalUuidToUsername = MojangAPI.uuidToUsername;
  const originalProfileLookup = prismaClient.profile.findUnique;
  const originalAddPlayer = game.addPlayerByDiscordId;
  (prismaClient as any).player.byDiscordSnowflake = async () => null;
  (prismaClient as any).playerPunishment.findFirst = async () => null;
  (prismaClient as any).playerPunishment.findMany = async () => [];
  (prismaClient as any).playerPunishment.updateMany = async () => ({
    count: 0,
  });
  (MojangAPI as any).usernameToUUID = async () =>
    "0123456789abcdef0123456789abcdef";
  (MojangAPI as any).uuidToUsername = async () => "FreshPlayer";
  (prismaClient.profile as any).findUnique = async () => null;
  (game as any).addPlayerByDiscordId = async (id: string, ign: string) => {
    const registered = player(id);
    registered.ignUsed = ign;
    game.teams.UNDECIDED.push(registered);
    return { error: false, playerInstance: registered };
  };

  try {
    const registerInteraction = createChatInputInteraction(member.id, {
      guild,
      channelId: config.channels.registration,
      strings: { ingamename: "FreshPlayer" },
    });
    await new RegisterCommand(teamCommand).execute(registerInteraction);
    assert(
      game.getPlayers().length === 1,
      "Registration should add the player"
    );

    const unregisterInteraction = createChatInputInteraction(member.id, {
      guild,
      channelId: config.channels.registration,
    });
    await new UnregisterCommand(teamCommand).execute(unregisterInteraction);
    assert(
      /successfully unregistered/i.test(replyText(unregisterInteraction)),
      "Unregister should succeed after announcement recovery"
    );
    assert(
      game.getPlayers().length === 0,
      "Unregister should remove the player"
    );
  } finally {
    (prismaClient as any).player.byDiscordSnowflake = originalByDiscord;
    (prismaClient as any).playerPunishment.findFirst = originalFindFirst;
    (prismaClient as any).playerPunishment.findMany = originalFindMany;
    (prismaClient as any).playerPunishment.updateMany = originalUpdateMany;
    (MojangAPI as any).usernameToUUID = originalUsernameToUuid;
    MojangAPI.uuidToUsername = originalUuidToUsername;
    prismaClient.profile.findUnique = originalProfileLookup;
    (game as any).addPlayerByDiscordId = originalAddPlayer;
    game.reset();
  }
});
