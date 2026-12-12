import { test } from "../framework/test";
import { assert } from "../framework/assert";
import { RandomTeamPickingSession } from "../../src/logic/teams/RandomTeamPickingSession";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import { Channels } from "../../src/Channels";

test("Random generation retains selected captains on their sides across rerolls", async () => {
  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  const red = { ...mkPlayer("red", "RedCap"), captain: true };
  const blue = { ...mkPlayer("blue", "BlueCap"), captain: true };
  const originalRandom = Math.random;
  try {
    Math.random = () => 0;
    for (const count of [2, 3, 8, 21, 30, 60]) {
      const rest = Array.from({ length: count - 2 }, (_, i) =>
        mkPlayer("p" + i, "Player" + i)
      );
      game.teams = { RED: [red], BLUE: [blue], UNDECIDED: rest };
      const session = new RandomTeamPickingSession();
      await session.initialize({
        deferred: true,
        editReply: async () => ({ edit: async () => {} }),
      } as any);
      assert(
        game.teams.RED.length === 1 && game.teams.BLUE.length === 1,
        "Preview does not commit"
      );
      await session.handleInteraction({
        customId: "random-team-generate-reroll",
        update: async () => {},
      } as any);
      const preview = session.proposedTeams;
      assert(
        preview.RED[0] === red && preview.BLUE[0] === blue,
        "Captains remain on their own sides"
      );
      assert(
        preview.BLUE.length === Math.ceil(count / 2) &&
          preview.RED.length === Math.floor(count / 2),
        "Balanced sizes"
      );
      await session.handleInteraction({
        customId: "random-team-accept",
        update: async () => {},
      } as any);
      assert(
        game.getCaptainOfTeam("RED") === red &&
          game.getCaptainOfTeam("BLUE") === blue,
        "Commit retains captains"
      );
      assert(
        game.teams.RED.every((p, i) => p === preview.RED[i]) &&
          game.teams.BLUE.every((p, i) => p === preview.BLUE[i]),
        "Commit matches preview"
      );
      assert(
        new Set(game.getPlayers()).size === count &&
          game.getPlayers().length === count,
        "Complete unique roster"
      );
      assert(game.hasFinalizedPlayableTeams(), "Teams can start");
      game.changeHowTeamsDecided(null);
    }
    game.resetTeams();
    const regenerated = game.simulateShuffledTeams();
    assert(
      regenerated.RED.filter((p) => p.captain).length === 1 &&
        regenerated.BLUE.filter((p) => p.captain).length === 1,
      "Reset retains captain identities on opposite sides"
    );
  } finally {
    Math.random = originalRandom;
    game.reset();
  }
});

function mkPlayer(id: string, ign: string) {
  return { discordSnowflake: id, ignUsed: ign, elo: 1000 } as any;
}

test("Random teams accept uses the previewed teams", async () => {
  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  const p1 = mkPlayer("p1", "One");
  const p2 = mkPlayer("p2", "Two");
  const p3 = mkPlayer("p3", "Three");
  const p4 = mkPlayer("p4", "Four");
  (game as any).teams = {
    RED: [],
    BLUE: [],
    UNDECIDED: [p1, p2, p3, p4],
  };

  const session = new RandomTeamPickingSession();
  let simulateCount = 0;
  const origSimulate = game.simulateShuffledTeams.bind(game);
  (game as any).simulateShuffledTeams = () => {
    simulateCount += 1;
    return simulateCount === 1
      ? { BLUE: [p1, p2], RED: [p3, p4] }
      : { BLUE: [p3, p4], RED: [p1, p2] };
  };

  const interaction: any = {
    deferred: true,
    replied: false,
    deferReply: async () => {},
    editReply: async (_payload: any) => ({
      edit: async () => {},
    }),
  };

  const button: any = {
    customId: "random-team-accept",
    update: async () => {},
  };

  const originalChannel = Channels.teamPicking;
  Channels.teamPicking = {
    id: "team-pick",
    isSendable: () => true,
    send: async () => ({ edit: async () => {} }),
    messages: { fetch: async () => ({ find: () => undefined }) },
  } as any;

  try {
    await session.initialize(interaction as any);
    await session.handleInteraction(button as any);
    assert(
      game
        .getPlayersOfTeam("BLUE")
        .some((p: any) => p.discordSnowflake === "p1"),
      "Should commit previewed BLUE team"
    );
    assert(
      game
        .getPlayersOfTeam("RED")
        .some((p: any) => p.discordSnowflake === "p3"),
      "Should commit previewed RED team"
    );
  } finally {
    (game as any).simulateShuffledTeams = origSimulate;
    Channels.teamPicking = originalChannel;
  }
});

test("Random team reroll updates the previewed teams used on accept", async () => {
  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  const p1 = mkPlayer("p1", "One");
  const p2 = mkPlayer("p2", "Two");
  const p3 = mkPlayer("p3", "Three");
  const p4 = mkPlayer("p4", "Four");
  (game as any).teams = {
    RED: [],
    BLUE: [],
    UNDECIDED: [p1, p2, p3, p4],
  };

  const session = new RandomTeamPickingSession();
  let simulateCount = 0;
  const origSimulate = game.simulateShuffledTeams.bind(game);
  (game as any).simulateShuffledTeams = () => {
    simulateCount += 1;
    return simulateCount === 1
      ? { BLUE: [p1, p2], RED: [p3, p4] }
      : { BLUE: [p3, p4], RED: [p1, p2] };
  };

  const interaction: any = {
    deferred: true,
    replied: false,
    deferReply: async () => {},
    editReply: async (_payload: any) => ({
      edit: async () => {},
    }),
  };

  const rerollButton: any = {
    customId: "random-team-generate-reroll",
    update: async () => {},
  };
  const acceptButton: any = {
    customId: "random-team-accept",
    update: async () => {},
  };

  const originalChannel = Channels.teamPicking;
  Channels.teamPicking = {
    id: "team-pick",
    isSendable: () => true,
    send: async () => ({ edit: async () => {} }),
    messages: { fetch: async () => ({ find: () => undefined }) },
  } as any;

  try {
    await session.initialize(interaction as any);
    const previous = session.proposedTeams;
    const originalEdit = session.embedMessage!.edit;
    for (const code of [10062, 50013, 10008]) {
      const failure = Object.assign(new Error("Discord failure"), { code });
      const button =
        code === 10062
          ? {
              ...rerollButton,
              update: async () => {
                throw failure;
              },
            }
          : rerollButton;
      session.embedMessage!.edit = (async () => {
        throw failure;
      }) as any;
      try {
        await session.handleInteraction(button);
        assert(
          code === 10008,
          "Only a missing message is handled by the obsolete-message guard"
        );
      } catch (error) {
        assert(
          error === failure && code !== 10008,
          "Discord failure propagates"
        );
      }
      assert(
        session.proposedTeams === previous,
        "Failed reroll must retain the visible proposal"
      );
    }
    session.embedMessage!.edit = originalEdit;
    await session.handleInteraction(rerollButton as any);
    await session.handleInteraction(acceptButton as any);
    assert(
      game
        .getPlayersOfTeam("BLUE")
        .some((p: any) => p.discordSnowflake === "p3"),
      "Accept should use the rerolled BLUE team"
    );
    assert(
      game
        .getPlayersOfTeam("RED")
        .some((p: any) => p.discordSnowflake === "p1"),
      "Accept should use the rerolled RED team"
    );
  } finally {
    (game as any).simulateShuffledTeams = origSimulate;
    Channels.teamPicking = originalChannel;
  }
});
