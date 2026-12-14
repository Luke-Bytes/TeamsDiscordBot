import { test } from "../framework/test";
import { assert } from "../framework/assert";
import MVPCommand, { MVP_OPEN_ROUTE } from "../../src/commands/MVPCommand";
import { Channels } from "../../src/Channels";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import {
  createChatInputInteraction,
  createControlInteraction,
  FakeGuild,
} from "../framework/mocks";
import { ConfigManager } from "../../src/ConfigManager";

test("MVP cannot vote before game finished", async () => {
  const cmd = new MVPCommand();
  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  game.isFinished = false;
  const cfg = ConfigManager.getConfig();
  const voter = {
    discordSnowflake: "V1",
    ignUsed: "Voter",
    captain: false,
  } as any;
  (game as any).teams = { RED: [voter], BLUE: [], UNDECIDED: [] };
  const i = createChatInputInteraction("V1", {
    channelId: cfg.channels.redTeamChat,
    subcommand: "vote",
    strings: { player: "X" },
  });
  await cmd.execute(i);
  const reply = i.replies.find((r) => r.type === "reply");
  assert(
    !!reply && /not finished/.test(String(reply.payload?.content)),
    "Blocks MVP voting before game finished"
  );
});

test("MVP voting validations (channel, same team, not captain, not self)", async () => {
  const cmd = new MVPCommand();
  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  game.isFinished = true;
  const cfg = ConfigManager.getConfig();
  const voter = {
    discordSnowflake: "V1",
    ignUsed: "Voter",
    captain: false,
  } as any;
  const redCap = {
    discordSnowflake: "RC1",
    ignUsed: "RedCap",
    captain: true,
  } as any;
  const redMate = {
    discordSnowflake: "R2",
    ignUsed: "RedMate",
    captain: false,
  } as any;
  const blueMate = {
    discordSnowflake: "B2",
    ignUsed: "BlueMate",
    captain: false,
  } as any;
  (game as any).teams = {
    RED: [voter, redCap, redMate],
    BLUE: [blueMate],
    UNDECIDED: [],
  };

  // Wrong channel
  let i = createChatInputInteraction("V1", {
    channelId: "some-other",
    subcommand: "vote",
    strings: { player: "RedMate" },
  });
  await cmd.execute(i);
  let reply = i.replies.find((r) => r.type === "reply");
  assert(
    !!reply &&
      /must use this command in your team's/.test(
        String(reply.payload?.content)
      ),
    "Requires team channel"
  );

  // Correct channel, but vote for captain
  i = createChatInputInteraction("V1", {
    channelId: cfg.channels.redTeamChat,
    subcommand: "vote",
    strings: { player: "RedCap" },
  });
  await cmd.execute(i);
  reply = i.replies.find((r) => r.type === "reply");
  assert(
    !!reply &&
      /cannot vote for a team captain/i.test(String(reply.payload?.content)),
    "Blocks captain votes"
  );

  // Self vote
  i = createChatInputInteraction("V1", {
    channelId: cfg.channels.redTeamChat,
    subcommand: "vote",
    strings: { player: "Voter" },
  });
  await cmd.execute(i);
  reply = i.replies.find((r) => r.type === "reply");
  assert(
    !!reply && /cannot vote for yourself/i.test(String(reply.payload?.content)),
    "Blocks self votes"
  );

  // Cross-team vote
  i = createChatInputInteraction("V1", {
    channelId: cfg.channels.redTeamChat,
    subcommand: "vote",
    strings: { player: "BlueMate" },
  });
  await cmd.execute(i);
  reply = i.replies.find((r) => r.type === "reply");
  assert(
    !!reply &&
      /only vote for players on your own team/i.test(
        String(reply.payload?.content)
      ),
    "Blocks cross-team votes"
  );

  // Success
  i = createChatInputInteraction("V1", {
    channelId: cfg.channels.redTeamChat,
    subcommand: "vote",
    strings: { player: "RedMate" },
  });
  await cmd.execute(i);
  reply = i.replies.find((r) => r.type === "reply");
  assert(
    !!reply && /has been recorded/i.test(String(reply.payload?.content)),
    "Records valid MVP vote"
  );
  assert(
    /\+1\s*Elo/i.test(String(reply.payload?.content)),
    "Success message mentions +1 Elo reward"
  );
});

test("MVP confirmations reflect effective rating without discarding votes", async () => {
  const game = CurrentGameManager.getCurrentGame();
  const cmd = new MVPCommand();
  for (const flags of [
    { noElo: false, organiserNoElo: false, isRelaxedSeason: false },
    { noElo: true, organiserNoElo: false, isRelaxedSeason: false },
    { noElo: false, organiserNoElo: true, isRelaxedSeason: false },
    { noElo: false, organiserNoElo: false, isRelaxedSeason: true },
  ]) {
    game.reset();
    try {
      Object.assign(game, flags, { isFinished: true });
      game.teams.RED = [
        { discordSnowflake: "V1", ignUsed: "Voter", captain: false },
        { discordSnowflake: "T1", ignUsed: "Target_", captain: false },
      ] as any;
      const interaction = createChatInputInteraction("V1", {
        channelId: ConfigManager.getConfig().channels.redTeamChat,
        subcommand: "vote",
        strings: { player: "Target_" },
      });
      await cmd.execute(interaction);
      const reply = interaction.replies.find((r) => r.type === "reply");
      const unrated = Object.values(flags).some(Boolean);
      assert(
        String(reply?.payload?.content).endsWith(
          unrated
            ? "Thanks for voting 🙂"
            : "You'll receive +1 Elo for voting 🙂"
        ),
        "Correct rating-aware confirmation"
      );
      assert(
        game.hasVotedMvp("V1") && game.mvpVotes.RED.T1 === 1,
        "Vote retained"
      );
      assert(
        !reply?.payload?.flags,
        "Confirmation remains public for recovery"
      );
    } finally {
      game.reset();
    }
  }
});

test("Interactive MVP ballots page eligible teammates and reject foreign, changed and repeated votes", async () => {
  const game = CurrentGameManager.getCurrentGame();
  const oldFeed = Channels.gameFeed;
  const guild = new FakeGuild();
  const command = new MVPCommand();
  const channelId = ConfigManager.getConfig().channels.redTeamChat;
  const ids = Array.from({ length: 30 }, (_, index) =>
    String(100000000000000000n + BigInt(index))
  );
  const open = () =>
    createControlInteraction(
      "button",
      MVP_OPEN_ROUTE + game.getLifecycleToken(),
      ids[0],
      {
        guild: guild as any,
        channelId,
      }
    );
  try {
    game.reset();
    game.announced = true;
    game.isFinished = true;
    game.teams.RED = ids.map((id, index) => ({
      discordSnowflake: id,
      ignUsed: "Red" + index,
      captain: index === 1,
    })) as any;
    game.teams.BLUE = [
      { discordSnowflake: "opponent", ignUsed: "Blue" },
    ] as any;
    Channels.gameFeed = { guild } as any;

    const first = open();
    await command.handleButtonPress(first);
    const select = first.replies.at(-1).payload.components[0].toJSON()
      .components[0];
    assert(select.options.length <= 25, "Discord option limit");
    assert(
      select.options.every(
        (option: any) => ![ids[0], ids[1], "opponent"].includes(option.value)
      ),
      "Only eligible teammates offered"
    );
    const choose = (
      id: string,
      value: string,
      actor = ids[0],
      targetGuild = guild
    ) =>
      createControlInteraction("string-select", id, actor, {
        guild: targetGuild as any,
        channelId,
        values: [value],
      });
    const foreign = choose(select.custom_id, ids[2], ids[2]);
    await command.handleSelectMenu(foreign);
    assert(!game.hasVotedMvp(ids[2]), "Foreign voter rejected");
    const wrongGuild = new FakeGuild();
    wrongGuild.id = "foreign-guild";
    await command.handleSelectMenu(
      choose(select.custom_id, ids[2], ids[0], wrongGuild)
    );
    assert(!game.hasVotedMvp(ids[0]), "Foreign guild rejected");

    const page = choose(select.custom_id, "page:next");
    await command.handleSelectMenu(page);
    const last = page.replies.at(-1).payload.components[0].toJSON()
      .components[0];
    assert(
      last.options.some((option: any) => option.value === ids[29]),
      "Last candidate reachable"
    );
    game.teams.RED.at(-1)!.captain = true;
    await command.handleSelectMenu(choose(last.custom_id, ids[29]));
    assert(
      !game.hasVotedMvp(ids[0]),
      "Changed captain eligibility checked on submission"
    );
    game.teams.RED.at(-1)!.captain = false;

    const current = open();
    await command.handleButtonPress(current);
    const ballot = current.replies.at(-1).payload.components[0].toJSON()
      .components[0];
    const vote = choose(ballot.custom_id, ids[2]);
    await command.handleSelectMenu(vote);
    assert(game.mvpVotes.RED[ids[2]] === 1, "Eligible vote recorded");
    const confirmation = vote.replies.at(-1).payload;
    assert(!confirmation.flags, "Recovery confirmation remains public");
    assert(
      confirmation.embeds[0].toJSON().footer.text === "mvp-ballot:" + ids[2],
      "Stable recovery target"
    );
    await command.handleSelectMenu(choose(ballot.custom_id, ids[2]));
    assert(game.mvpVotes.RED[ids[2]] === 1, "Replayed ballot cannot add votes");

    game.reset();
    game.announced = true;
    game.isFinished = true;
    await command.handleSelectMenu(choose(ballot.custom_id, ids[2]));
    assert(!game.hasVotedMvp(ids[0]), "Previous game ballot rejected");
  } finally {
    game.reset();
    Channels.gameFeed = oldFeed;
  }
});

test("Voting MVP grants +1 Elo at Elo calculation time", async () => {
  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  game.isFinished = true;
  game.gameWinner = "RED";

  const voter = {
    discordSnowflake: "V100",
    ignUsed: "Voter",
    captain: false,
    elo: 1000,
    winStreak: 0,
  } as any;
  const target = {
    discordSnowflake: "T100",
    ignUsed: "Target",
    captain: false,
    elo: 1000,
    winStreak: 0,
  } as any;
  (game as any).teams = { RED: [voter, target], BLUE: [], UNDECIDED: [] };
  game.calculateMeanEloAndExpectedScore();

  const { Elo } = await import("../../src/logic/Elo");
  const elo = new Elo();

  const beforeVote = elo.calculateNewElo(voter);
  game.voteMvp("V100", "T100");
  const afterVote = elo.calculateNewElo(voter);

  assert(
    afterVote - beforeVote === 1,
    `Expected +1 Elo, got ${afterVote - beforeVote}`
  );
});
