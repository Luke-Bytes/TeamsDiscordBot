import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  createChatInputInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import GameCommand, {
  GAME_START_BUTTON_ID,
  createGameStartPrompt,
} from "../../src/commands/GameCommand";
import TeamCommand from "../../src/commands/TeamCommand";
import { GameInstance } from "../../src/database/GameInstance";
import { ConfigManager } from "../../src/ConfigManager";
import { PermissionsUtil } from "../../src/util/PermissionsUtil";
import { DraftTeamPickingSession } from "../../src/logic/teams/DraftTeamPickingSession";

function playableGame(game: GameInstance) {
  game.announced = true;
  game.teams.RED = [
    { discordSnowflake: "red", captain: true },
    { discordSnowflake: "red2" },
  ] as any;
  game.teams.BLUE = [
    { discordSnowflake: "blue", captain: true },
    { discordSnowflake: "blue2" },
  ] as any;
  game.changeHowTeamsDecided("SNAKE_DRAFT");
}

function makeButtonInteraction(guild: any, userId: string) {
  const replies: any[] = [];
  return {
    customId: `${GAME_START_BUTTON_ID}:${GameInstance.getInstance().getLifecycleToken()}`,
    guild,
    user: { id: userId },
    client: { users: {} },
    replies,
    reply: async (payload: any) => replies.push({ type: "reply", payload }),
    update: async (payload: any) => replies.push({ type: "update", payload }),
    editReply: async (payload: any) =>
      replies.push({ type: "editReply", payload }),
  } as any;
}

test("team finalization publishes one shared start-game prompt", async () => {
  const command = new TeamCommand();
  const followUps: any[] = [];
  const session = {
    state: "inProgress",
    getState() {
      return this.state;
    },
    async handleInteraction() {
      this.state = "finalized";
    },
  } as any;
  command.teamPickingSession = session;
  const staleReplies: any[] = [];
  const interaction = {
    guild: {},
    followUp: async (payload: any) => followUps.push(payload),
    reply: async (payload: any) => staleReplies.push(payload),
  } as any;

  await command.handleButtonPress(interaction);
  await command.handleButtonPress(interaction);

  assertEqual(followUps.length, 1, "Prompt should be published once");
  assertEqual(
    staleReplies.length,
    1,
    "Repeat click should be acknowledged as stale"
  );
  assert(
    followUps[0].components[0].components[0].data.custom_id ===
      `${GAME_START_BUTTON_ID}:${GameInstance.getInstance().getLifecycleToken()}`,
    "Prompt should contain the game-scoped start button"
  );
  assert(
    followUps[0].components[0].components[0].data.style === 3,
    "Start button should be green"
  );
});

test("start-game button denies non-organisers without changing its prompt", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  const guild = new FakeGuild() as any;
  guild.addMember(new FakeGuildMember("player"));
  const interaction = makeButtonInteraction(guild, "player");
  const command = new GameCommand();
  let workflowCalls = 0;
  (command as any).runGameStartWorkflow = async () => {
    workflowCalls += 1;
  };

  await command.handleButtonPress(interaction);

  assertEqual(workflowCalls, 0, "Denied click should not start the workflow");
  assertEqual(game.getGameStartStatus(), "idle", "Guard should remain idle");
  assertEqual(interaction.replies.length, 1, "Denial should reply once");
  assert(
    interaction.replies[0].type === "reply" &&
      interaction.replies[0].payload.flags !== undefined,
    "Denial should be ephemeral"
  );
});

test("simultaneous slash and button starts execute the workflow once", async () => {
  const originalAuth = PermissionsUtil.isUserAuthorised;
  const previousTeam = TeamCommand.instance;
  new TeamCommand();
  (PermissionsUtil as any).isUserAuthorised = async () => true;
  const game = GameInstance.getInstance();
  game.reset();
  playableGame(game);
  const guild = new FakeGuild() as any;
  const organiserId = "organiser";
  guild.addMember(
    new FakeGuildMember(organiserId, [
      ConfigManager.getConfig().roles.organiserRole,
    ])
  );
  const command = new GameCommand();
  let workflowCalls = 0;
  let finishWorkflow!: () => void;
  const workflowWait = new Promise<void>((resolve) => {
    finishWorkflow = resolve;
  });
  let signalStarted!: () => void;
  const workflowStarted = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  (command as any).runGameStartWorkflow = async () => {
    workflowCalls += 1;
    signalStarted();
    await workflowWait;
  };
  const slash = createChatInputInteraction(organiserId, {
    guild,
    subcommand: "start",
  }) as any;
  slash.client = { users: {} };
  const button = makeButtonInteraction(guild, organiserId);

  try {
    const slashPromise = command.execute(slash);
    const buttonPromise = command.handleButtonPress(button);
    await workflowStarted;
    assertEqual(workflowCalls, 1, "Only one attempt should enter the workflow");
    assertEqual(
      game.getGameStartStatus(),
      "starting",
      "First attempt should hold the guard"
    );
    finishWorkflow();
    await Promise.all([slashPromise, buttonPromise]);
    assertEqual(game.getGameStartStatus(), "started", "Start should complete");

    const later = makeButtonInteraction(guild, organiserId);
    await command.handleButtonPress(later);
    assertEqual(workflowCalls, 1, "Later click should not rerun workflow");
    assert(
      later.replies.some(
        (entry: any) =>
          entry.type === "editReply" &&
          String(entry.payload?.content).includes("already been started")
      ),
      "Later click should explain that the game already started after acknowledgement"
    );
  } finally {
    finishWorkflow();
    TeamCommand.instance = previousTeam;
    (PermissionsUtil as any).isUserAuthorised = originalAuth;
    game.reset();
  }
});

test("failed button start releases guard and restores retry button", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  playableGame(game);
  const guild = new FakeGuild() as any;
  const organiserId = "organiser";
  guild.addMember(
    new FakeGuildMember(organiserId, [
      ConfigManager.getConfig().roles.organiserRole,
    ])
  );
  const command = new GameCommand();
  (command as any).runGameStartWorkflow = async () => {
    throw new Error("expected test failure");
  };
  const interaction = makeButtonInteraction(guild, organiserId);

  await command.handleButtonPress(interaction);

  assertEqual(
    game.getGameStartStatus(),
    "idle",
    "Failure should release guard"
  );
  const restored = interaction.replies.find(
    (entry: any) => entry.type === "editReply"
  )?.payload;
  assert(
    restored?.components?.[0]?.components?.[0]?.data?.custom_id ===
      `${GAME_START_BUTTON_ID}:${GameInstance.getInstance().getLifecycleToken()}`,
    "Failure should restore the same-game retry button"
  );

  (command as any).runGameStartWorkflow = async () => {};
  const retry = makeButtonInteraction(guild, organiserId);
  await command.handleButtonPress(retry);
  assertEqual(
    game.getGameStartStatus(),
    "started",
    "Restored button should allow a successful retry"
  );
  game.reset();
});

test("Slash and button start reject unfinished teams without side effects and allow a confirmed small match", async () => {
  const previousTeam = TeamCommand.instance;
  const originalAuth = PermissionsUtil.isUserAuthorised;
  const game = GameInstance.getInstance();
  const team = new TeamCommand();
  const guild = new FakeGuild() as any;
  const organiser = "organiser";
  guild.addMember(
    new FakeGuildMember(organiser, [
      ConfigManager.getConfig().roles.organiserRole,
    ])
  );
  const command = new GameCommand();
  let starts = 0;
  let preparations = 0;
  const originalPrepare = game.scenarios.prepareRuntime;
  (command as any).runGameStartWorkflow = async () => {
    starts++;
  };
  game.scenarios.prepareRuntime = () => {
    preparations++;
  };
  (PermissionsUtil as any).isUserAuthorised = async () => true;
  try {
    game.reset();
    const draft = new DraftTeamPickingSession("snake");
    const cases = [
      {
        announced: false,
        method: "SNAKE_DRAFT",
        active: false,
        empty: false,
        expected: /announced/i,
      },
      {
        announced: true,
        method: null,
        active: true,
        empty: false,
        expected: /active team-picking/i,
      },
      {
        announced: true,
        method: "SNAKE_DRAFT",
        active: true,
        empty: false,
        expected: /active team-picking/i,
      },
      {
        announced: true,
        method: null,
        active: false,
        empty: false,
        expected: /finalise teams/i,
      },
      {
        announced: true,
        method: "SNAKE_DRAFT",
        active: false,
        empty: true,
        expected: /finalise teams/i,
      },
    ] as const;
    for (const [index, item] of cases.entries()) {
      playableGame(game);
      game.announced = item.announced;
      game.changeHowTeamsDecided(item.method);
      if (item.empty) game.teams.BLUE = [];
      draft.finishedPicking = index === 2;
      team.teamPickingSession = item.active ? draft : undefined;
      const slash = createChatInputInteraction(organiser, {
        guild,
        subcommand: "start",
      });
      const button = makeButtonInteraction(guild, organiser);
      await command.execute(slash);
      await command.handleButtonPress(button);
      for (const interaction of [slash, button]) {
        assert(
          interaction.replies.some(
            (r: any) =>
              r.type === "editReply" &&
              item.expected.test(String(r.payload?.content))
          ),
          "Explains blocked start"
        );
      }
      assertEqual(
        game.getGameStartStatus(),
        "idle",
        "Rejected start leaves lifecycle unchanged"
      );
      assertEqual(
        starts + preparations,
        0,
        "No workflow or scenario preparation"
      );
    }
    playableGame(game);
    game.teams.RED.pop();
    game.teams.BLUE.pop();
    const late = { discordSnowflake: "late" } as any;
    game.teams.UNDECIDED = [late];
    game.addLateSignup("late");
    team.teamPickingSession = undefined;
    const slash = createChatInputInteraction(organiser, {
      guild,
      subcommand: "start",
    });
    await command.execute(slash);
    const valid = makeButtonInteraction(guild, organiser);
    await command.handleButtonPress(valid);
    for (const interaction of [slash, valid]) {
      const warning = interaction.replies.find(
        (r: any) => r.type === "editReply"
      )?.payload;
      assert(
        /RED: 1, BLUE: 1/.test(warning?.content),
        "Warning explains the team sizes"
      );
      assert(
        warning?.components?.[0]?.components?.[0]?.data?.custom_id,
        "Explicit confirmation available"
      );
    }
    assertEqual(
      starts + preparations,
      0,
      "A warning does not start or prepare the game"
    );
    assertEqual(
      game.getGameStartStatus(),
      "idle",
      "Small teams await confirmation"
    );

    const confirmation = makeButtonInteraction(guild, organiser);
    confirmation.customId =
      valid.replies.at(-1).payload.components[0].components[0].data.custom_id;
    game.teams.BLUE.push({ discordSnowflake: "blue2" } as any);
    await command.handleButtonPress(confirmation);
    assertEqual(
      starts + preparations,
      0,
      "Changed small-team sizes require fresh confirmation"
    );
    const fresh = makeButtonInteraction(guild, organiser);
    fresh.customId =
      confirmation.replies.at(
        -1
      ).payload.components[0].components[0].data.custom_id;
    assert(
      /RED: 1, BLUE: 2/.test(confirmation.replies.at(-1).payload.content),
      "Updated asymmetric roster is shown"
    );
    await command.handleButtonPress(fresh);
    assertEqual(
      starts,
      1,
      "Confirmed small match may start with a late signup waiting"
    );
    assertEqual(
      game.getGameStartStatus(),
      "started",
      "Valid start advances lifecycle"
    );
    assertEqual(
      game.teams.UNDECIDED[0],
      late,
      "Late signup remains unassigned"
    );

    game.reset();
    playableGame(game);
    game.teams.RED.pop();
    game.teams.BLUE.pop();
    const prompt = createGameStartPrompt(
      "Teams have been selected! Start game?"
    );
    const control = prompt.components[0].components[0].data as any;
    assert(
      /RED: 1, BLUE: 1/.test(prompt.content),
      "Finalisation prompt explicitly warns about 1v1"
    );
    assertEqual(control.style, 4, "Small teams use an explicit warning button");
    const oneVsOne = makeButtonInteraction(guild, organiser);
    oneVsOne.customId = control.custom_id;
    await command.handleButtonPress(oneVsOne);
    assertEqual(starts, 2, "An intentional 1v1 can start after confirmation");
    assertEqual(
      game.getGameStartStatus(),
      "started",
      "Confirmed 1v1 advances lifecycle"
    );
  } finally {
    game.scenarios.prepareRuntime = originalPrepare;
    (PermissionsUtil as any).isUserAuthorised = originalAuth;
    TeamCommand.instance = previousTeam;
    game.reset();
  }
});

test("Old game and unscoped legacy start buttons cannot begin a newer game", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  const guild = new FakeGuild() as any;
  const organiserId = "organiser";
  guild.addMember(
    new FakeGuildMember(organiserId, [
      ConfigManager.getConfig().roles.organiserRole,
    ])
  );
  const oldId = `${GAME_START_BUTTON_ID}:${game.getLifecycleToken()}`;
  game.reset();
  game.announced = true;
  game.gameId = game.getLifecycleToken();
  const command = new GameCommand();
  let starts = 0;
  (command as any).runGameStartWorkflow = async () => {
    starts++;
  };
  const oldButton = makeButtonInteraction(guild, organiserId);
  oldButton.customId = oldId;
  await command.handleButtonPress(oldButton);
  assertEqual(starts, 0, "old game button rejected");
  assert(
    oldButton.replies.some((entry: any) =>
      String(entry.payload?.content).includes("old or unverified")
    ),
    "stale button diagnosis"
  );
  const legacy = makeButtonInteraction(guild, organiserId);
  legacy.customId = GAME_START_BUTTON_ID;
  await command.handleButtonPress(legacy);
  assertEqual(starts, 0, "unscoped old-version button rejected");
  assertEqual(game.getGameStartStatus(), "idle", "new game untouched");
  game.reset();
});

test("reset and confirmed announcement return game-start guard to idle", () => {
  const game = GameInstance.getInstance();
  game.reset();
  assertEqual(game.tryBeginGameStart(), "acquired", "Start should acquire");
  game.completeGameStart();
  game.beginConfirmedAnnouncement();
  assertEqual(
    game.getGameStartStatus(),
    "idle",
    "New announcement should reset start guard"
  );
  assertEqual(game.tryBeginGameStart(), "acquired", "Start should reacquire");
  game.completeGameStart();
  game.reset();
  assertEqual(
    game.getGameStartStatus(),
    "idle",
    "Full reset should clear guard"
  );
});
