import { test } from "../framework/test";
import { assert } from "../framework/assert";
import TeamCommand from "../../src/commands/TeamCommand";
import {
  createChatInputInteraction,
  createControlInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import { ConfigManager } from "../../src/ConfigManager";
import { Channels } from "../../src/Channels";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import { withImmediateTimers } from "../framework/timers";
import { GuildMemberRoleManager } from "discord.js";
import PlanCommand, { PLAN_OPEN_ROUTE } from "../../src/commands/PlanCommand";
import { openNormalGamePanel } from "../../src/commands/NormalGamePanel";
import { NORMAL_GAME_PANEL_ROUTE } from "../../src/logic/gameFeed/NormalGameFeedControls";
import { DraftTeamPickingSession } from "../../src/logic/teams/DraftTeamPickingSession";

function makePlayer(id: string, ign: string, elo: number, captain = false) {
  return { discordSnowflake: id, ignUsed: ign, elo, captain } as any;
}

function snowflake(n: number) {
  return `10000000000000000${String(n).padStart(2, "0")}`;
}

function setupGuildWithMembers(ids: string[], organiserId: string) {
  const config = ConfigManager.getConfig();
  const guild = new FakeGuild() as any;
  const organiser = new FakeGuildMember(organiserId);
  organiser.roles.add(config.roles.organiserRole);
  try {
    Object.setPrototypeOf(
      organiser.roles,
      (GuildMemberRoleManager as any).prototype
    );
  } catch {
    // ignore
  }
  guild.addMember(organiser as any);

  ids.forEach((id) => guild.addMember(new FakeGuildMember(id) as any));
  return { guild, organiser };
}

function stubTeamPickingChannel() {
  (Channels as any).teamPicking = {
    id: "teamPickingChannel",
    isSendable: () => true,
    send: async (_payload: any) => ({
      edit: async (_next: any) => {},
      delete: async () => {},
      embeds: [],
    }),
    messages: {
      fetch: async () => ({
        find: () => undefined,
      }),
    },
  } as any;
}

function stubAnnouncementChannel() {
  (Channels as any).announcements = {
    isSendable: () => true,
    send: async (_payload: any) => ({
      edit: async (_next: any) => {},
      delete: async () => {},
      embeds: [],
    }),
  } as any;
  (Channels as any).registration = {
    isTextBased: () => true,
    send: async () => ({}),
  } as any;
  (Channels as any).gameFeed = {
    id: ConfigManager.getConfig().channels.gameFeed,
    isSendable: () => true,
    send: async () => ({}),
  } as any;
}

function assertNoDuplicates(game: any) {
  const all = [...game.teams.RED, ...game.teams.BLUE, ...game.teams.UNDECIDED];
  const ids = all.map((p: any) => p.discordSnowflake);
  const unique = new Set(ids);
  assert(ids.length === unique.size, "No duplicate players across teams");
}

function assertRosterMatches(game: any, expectedIds: string[]) {
  const all = [...game.teams.RED, ...game.teams.BLUE, ...game.teams.UNDECIDED];
  const ids = all.map((p: any) => p.discordSnowflake).sort();
  const expected = [...expectedIds].sort();
  assert(
    ids.join(",") === expected.join(","),
    "Roster matches registered players"
  );
}

function assertRolesMatchTeams(guild: any, game: any) {
  const config = ConfigManager.getConfig();
  for (const p of game.teams.RED) {
    const m = guild.members.cache.get(p.discordSnowflake);
    assert(
      m.roles.cache.has(config.roles.redTeamRole),
      "Red team role assigned"
    );
    assert(
      !m.roles.cache.has(config.roles.blueTeamRole),
      "Blue role not present for red"
    );
  }
  for (const p of game.teams.BLUE) {
    const m = guild.members.cache.get(p.discordSnowflake);
    assert(
      m.roles.cache.has(config.roles.blueTeamRole),
      "Blue team role assigned"
    );
    assert(
      !m.roles.cache.has(config.roles.redTeamRole),
      "Red role not present for blue"
    );
  }
}

async function runGenerate(
  teamCmd: TeamCommand,
  guild: any,
  organiserId: string,
  method: string
) {
  const i = createChatInputInteraction(organiserId, {
    guild,
    member: guild.members.cache.get(organiserId),
    subcommand: "generate",
    strings: { method },
  }) as any;
  i.inGuild = () => true;
  i.guild = guild;
  i.deferReply = async () => {
    i.deferred = true;
    return {};
  };
  i.editReply = async (_payload: any) => ({
    edit: async () => {},
    delete: async () => {},
    embeds: [],
  });
  await teamCmd.execute(i);
}

async function runConfirm(teamCmd: TeamCommand, customId: string, guild: any) {
  const interaction: any = {
    customId,
    guild,
    update: async () => {},
    followUp: async () => {},
  };
  await teamCmd.handleButtonPress(interaction);
}

// Announcement flow not needed for these tests; game.announced is set directly.

// Edge/sad path: snake draft cancel then switch to draft

test("Start snake draft, cancel mid run, then switch to draft", () =>
  withImmediateTimers(async () => {
    const config = ConfigManager.getConfig();
    const ids = [1, 2, 3, 4, 5, 6].map(snowflake);
    const { guild, organiser } = setupGuildWithMembers(ids, "ORG");
    const origClean = (DiscordUtil as any).cleanUpAllChannelMessages;
    const origGetMember = DiscordUtil.getGuildMember;
    const origTeamPicking = (Channels as any).teamPicking;
    const origAnnouncements = (Channels as any).announcements;
    const origRegistration = (Channels as any).registration;
    const origGameFeed = (Channels as any).gameFeed;
    try {
      stubTeamPickingChannel();
      stubAnnouncementChannel();
      (DiscordUtil as any).cleanUpAllChannelMessages = async () => {};
      (DiscordUtil as any).getGuildMember = () => organiser as any;

      const game = CurrentGameManager.getCurrentGame();
      game.reset();
      game.announced = true;
      game.teams.RED = [makePlayer(ids[0], "RedCap", 1200, true)];
      game.teams.BLUE = [makePlayer(ids[1], "BlueCap", 1200, true)];
      game.teams.UNDECIDED = [
        makePlayer(ids[2], "A", 1000),
        makePlayer(ids[3], "B", 1000),
        makePlayer(ids[4], "C", 1000),
        makePlayer(ids[5], "D", 1000),
      ];

      const teamCmd = new TeamCommand();
      await runGenerate(teamCmd, guild, organiser.id, "snake");
      assert(teamCmd.isTeamPickingSessionActive(), "Snake session active");

      const cancel = createChatInputInteraction(organiser.id, {
        guild,
        member: guild.members.cache.get(organiser.id),
        subcommand: "cancel",
      }) as any;
      cancel.inGuild = () => true;
      cancel.guild = guild;
      await teamCmd.execute(cancel);

      assert(!teamCmd.isTeamPickingSessionActive(), "Session cancelled");

      await runGenerate(teamCmd, guild, organiser.id, "draft");
      assert(teamCmd.isTeamPickingSessionActive(), "Draft session active");

      // Roles should still only be captains at this stage.
      const redCapMember = guild.members.cache.get(ids[0]);
      assert(
        redCapMember.roles.cache.has(config.roles.redTeamRole),
        "Red captain role assigned"
      );
    } finally {
      (DiscordUtil as any).cleanUpAllChannelMessages = origClean;
      (DiscordUtil as any).getGuildMember = origGetMember;
      (Channels as any).teamPicking = origTeamPicking;
      (Channels as any).announcements = origAnnouncements;
      (Channels as any).registration = origRegistration;
      (Channels as any).gameFeed = origGameFeed;
    }
  }));

test("Normal team method menu uses the existing preview and rejects duplicate and stale submissions", async () => {
  const { teamGenerationRow } = await import(
    "../../src/commands/NormalTeamGeneration"
  );
  const ids = [1, 2, 3, 4].map((n) => snowflake(80 + n));
  const { guild, organiser } = setupGuildWithMembers(ids, "ORG");
  const oldPicking = Channels.teamPicking;
  const oldFeed = Channels.gameFeed;
  const oldClean = DiscordUtil.cleanUpAllChannelMessages;
  const game = CurrentGameManager.getCurrentGame();
  try {
    stubTeamPickingChannel();
    (Channels.teamPicking as any).guild = guild;
    Channels.gameFeed = { guild } as any;
    DiscordUtil.cleanUpAllChannelMessages = async () => {};
    game.reset();
    game.announced = true;
    game.teams.UNDECIDED = ids.map((id) => makePlayer(id, id, 1000));
    const cmd = new TeamCommand();
    const owner = {
      userId: organiser.id,
      guildId: guild.id,
      channelId: "feed",
    };
    const makeId = () =>
      teamGenerationRow(game, owner).components[0].toJSON().custom_id;
    const replies: unknown[] = [];
    const select = (id: string, userId = organiser.id) =>
      ({
        guild,
        guildId: guild.id,
        channelId: "feed",
        customId: id,
        user: { id: userId },
        values: ["random"],
        deferReply: async () => {},
        reply: async (value: unknown) => {
          replies.push(value);
        },
        editReply: async () => ({
          edit: async () => {},
          delete: async () => {},
          embeds: [],
        }),
      }) as any;
    const id = makeId();
    await cmd.handleSelectMenu(select(id, "OTHER"));
    assert(
      !cmd.isTeamPickingSessionActive(),
      "Other owner cannot initiate preview"
    );
    await cmd.handleSelectMenu(select(id));
    assert(cmd.isTeamPickingSessionActive(), "Select opens normal preview");
    const original = cmd.teamPickingSession;
    await cmd.handleSelectMenu(select(id));
    assert(
      cmd.teamPickingSession === original,
      "Duplicate selection preserves preview"
    );
    const stale = makeId();
    await cmd.resetTeamPickingSession();
    game.reset();
    game.announced = true;
    await cmd.handleSelectMenu(select(stale));
    assert(
      !cmd.isTeamPickingSessionActive(),
      "Old selector cannot start new match"
    );
    assert(replies.length === 3, "Invalid requests acknowledged");

    for (const source of ["menu", "slash"]) {
      game.teams.UNDECIDED = ids.map((id) => makePlayer(id, id, 1000));
      const role = ConfigManager.getConfig().roles.organiserRole;
      await organiser.roles.add(role);
      DiscordUtil.cleanUpAllChannelMessages = async () => {
        await organiser.roles.remove(role);
      };
      if (source === "menu") {
        await cmd.handleSelectMenu(select(makeId()));
      } else {
        await runGenerate(cmd, guild, organiser.id, "random");
      }
      assert(
        !cmd.isTeamPickingSessionActive(),
        source + " rechecks organiser permission after cleanup"
      );
    }
  } finally {
    game.reset();
    Channels.teamPicking = oldPicking;
    Channels.gameFeed = oldFeed;
    DiscordUtil.cleanUpAllChannelMessages = oldClean;
  }
});

// Happy path: random -> accept -> generate balance after cancel

// Edge case: cancel random preview then generate elo should reassign roles cleanly

test("Cancel random preview then generate elo assigns roles cleanly", () =>
  withImmediateTimers(async () => {
    const ids = [1, 2, 3, 4, 5, 6].map((n) => snowflake(30 + n));
    const { guild, organiser } = setupGuildWithMembers(ids, "ORG3");
    const origClean = (DiscordUtil as any).cleanUpAllChannelMessages;
    const origGetMember = DiscordUtil.getGuildMember;
    const origTeamPicking = (Channels as any).teamPicking;
    const origAnnouncements = (Channels as any).announcements;
    const origRegistration = (Channels as any).registration;
    const origGameFeed = (Channels as any).gameFeed;
    try {
      stubTeamPickingChannel();
      stubAnnouncementChannel();
      (DiscordUtil as any).cleanUpAllChannelMessages = async () => {};
      (DiscordUtil as any).getGuildMember = () => organiser as any;

      const game = CurrentGameManager.getCurrentGame();
      game.reset();
      game.announced = true;
      game.teams.UNDECIDED = ids.map((id, idx) =>
        makePlayer(id, `IGN${id}`, 1500 - idx * 50)
      );

      const teamCmd = new TeamCommand();
      await runGenerate(teamCmd, guild, organiser.id, "random");
      await runConfirm(teamCmd, "random-team-generate-cancel", guild);
      assert(!teamCmd.isTeamPickingSessionActive(), "Cancelled preview");

      await runGenerate(teamCmd, guild, organiser.id, "elo");
      await runConfirm(teamCmd, "random-team-accept", guild);

      assertNoDuplicates(game);
      assertRosterMatches(game, ids);
      assertRolesMatchTeams(guild, game);
    } finally {
      (DiscordUtil as any).cleanUpAllChannelMessages = origClean;
      (DiscordUtil as any).getGuildMember = origGetMember;
      (Channels as any).teamPicking = origTeamPicking;
      (Channels as any).announcements = origAnnouncements;
      (Channels as any).registration = origRegistration;
      (Channels as any).gameFeed = origGameFeed;
    }
  }));

// Sad path: generate draft without captains then switch to random

test("Draft generate without captains fails, random still works", () =>
  withImmediateTimers(async () => {
    const ids = [1, 2, 3, 4].map((n) => snowflake(40 + n));
    const { guild, organiser } = setupGuildWithMembers(ids, "ORG4");
    const origClean = (DiscordUtil as any).cleanUpAllChannelMessages;
    const origGetMember = DiscordUtil.getGuildMember;
    const origTeamPicking = (Channels as any).teamPicking;
    const origAnnouncements = (Channels as any).announcements;
    const origRegistration = (Channels as any).registration;
    const origGameFeed = (Channels as any).gameFeed;
    try {
      stubTeamPickingChannel();
      stubAnnouncementChannel();
      (DiscordUtil as any).cleanUpAllChannelMessages = async () => {};
      (DiscordUtil as any).getGuildMember = () => organiser as any;

      const game = CurrentGameManager.getCurrentGame();
      game.reset();
      game.announced = true;
      game.teams.UNDECIDED = ids.map((id, idx) =>
        makePlayer(id, `IGN${id}`, 1000 + idx * 10)
      );

      const teamCmd = new TeamCommand();
      await runGenerate(teamCmd, guild, organiser.id, "draft");
      const reply = (teamCmd as any).teamPickingSession;
      assert(!reply, "Draft session should not start without captains");

      await runGenerate(teamCmd, guild, organiser.id, "random");
      await runConfirm(teamCmd, "random-team-accept", guild);
      assertNoDuplicates(game);
      assertRosterMatches(game, ids);
      assertRolesMatchTeams(guild, game);
    } finally {
      (DiscordUtil as any).cleanUpAllChannelMessages = origClean;
      (DiscordUtil as any).getGuildMember = origGetMember;
      (Channels as any).teamPicking = origTeamPicking;
      (Channels as any).announcements = origAnnouncements;
      (Channels as any).registration = origRegistration;
      (Channels as any).gameFeed = origGameFeed;
    }
  }));

// Edge case: confirm teams then reset and generate again should remove roles

test("Confirm random then reset teams and generate balance", () =>
  withImmediateTimers(async () => {
    const ids = [1, 2, 3, 4, 5, 6].map((n) => snowflake(50 + n));
    const { guild, organiser } = setupGuildWithMembers(ids, "ORG5");
    const origClean = (DiscordUtil as any).cleanUpAllChannelMessages;
    const origGetMember = DiscordUtil.getGuildMember;
    const origTeamPicking = (Channels as any).teamPicking;
    const origAnnouncements = (Channels as any).announcements;
    const origRegistration = (Channels as any).registration;
    const origGameFeed = (Channels as any).gameFeed;
    try {
      stubTeamPickingChannel();
      stubAnnouncementChannel();
      (DiscordUtil as any).cleanUpAllChannelMessages = async () => {};
      (DiscordUtil as any).getGuildMember = () => organiser as any;

      const game = CurrentGameManager.getCurrentGame();
      game.reset();
      game.announced = true;
      game.teams.UNDECIDED = ids.map((id, idx) =>
        makePlayer(id, `IGN${id}`, 1000 + idx * 5)
      );

      const teamCmd = new TeamCommand();
      await runGenerate(teamCmd, guild, organiser.id, "random");
      await runConfirm(teamCmd, "random-team-accept", guild);

      const reset = createChatInputInteraction(organiser.id, {
        guild,
        member: guild.members.cache.get(organiser.id),
        subcommand: "reset",
      }) as any;
      reset.inGuild = () => true;
      reset.guild = guild;
      reset.deferReply = async () => ({}) as any;
      reset.editReply = async (_payload: any) => ({}) as any;
      await teamCmd.execute(reset);

      await runGenerate(teamCmd, guild, organiser.id, "balance");
      await runConfirm(teamCmd, "random-team-accept", guild);

      assertNoDuplicates(game);
      assertRosterMatches(game, ids);
      assertRolesMatchTeams(guild, game);
    } finally {
      (DiscordUtil as any).cleanUpAllChannelMessages = origClean;
      (DiscordUtil as any).getGuildMember = origGetMember;
      (Channels as any).teamPicking = origTeamPicking;
      (Channels as any).announcements = origAnnouncements;
      (Channels as any).registration = origRegistration;
      (Channels as any).gameFeed = origGameFeed;
    }
  }));

test("Draft startup needs no interaction and survives an expired optional response", async () => {
  const game = CurrentGameManager.getCurrentGame();
  const oldPicking = Channels.teamPicking;
  const oldFeed = Channels.gameFeed;
  const oldRed = Channels.redTeamChat;
  const oldBlue = Channels.blueTeamChat;
  const sessions = [
    new DraftTeamPickingSession("snake"),
    new DraftTeamPickingSession("draft"),
  ];
  try {
    game.reset();
    game.announced = true;
    game.teams.RED = [makePlayer(snowflake(1), "RedCap", 1000, true)];
    game.teams.BLUE = [makePlayer(snowflake(2), "BlueCap", 1000, true)];
    stubTeamPickingChannel();
    Channels.gameFeed = undefined as any;
    Channels.redTeamChat = undefined as any;
    Channels.blueTeamChat = undefined as any;
    await sessions[0].start();
    await sessions[1].start(async () => {
      throw Object.assign(new Error("Expired"), { code: 10062 });
    });
    for (const session of sessions) {
      assert(session.getState() === "inProgress", "Draft remains active");
      assert(
        session.embedMessage && session.finishedPicking,
        "Essential draft proposal exists"
      );
    }
  } finally {
    for (const session of sessions) await session.cancelSession();
    game.reset();
    Channels.teamPicking = oldPicking;
    Channels.gameFeed = oldFeed;
    Channels.redTeamChat = oldRed;
    Channels.blueTeamChat = oldBlue;
  }
});

test("Captain plan controls are owner, message, roster and match bound", async () => {
  const game = CurrentGameManager.getCurrentGame();
  const oldChat = Channels.redTeamChat;
  const ids = [21, 22, 23, 24].map(snowflake);
  const { guild } = setupGuildWithMembers(ids, "ORG-PLAN");
  const captain = guild.members.cache.get(ids[0]);
  const captainRole = ConfigManager.getConfig().roles.captainRole;
  const channelId = ConfigManager.getConfig().channels.redTeamChat;
  const cmd = new PlanCommand();
  let nextMessage = 0;
  const prepare = async (actor = ids[0]) => {
    const slash = createChatInputInteraction(actor, {
      guild,
      member: guild.members.cache.get(actor),
      channelId,
      subcommand: "make",
      strings: { bunker: "One", gold: "Two", farmer: "Three" },
    }) as any;
    const messageId = "plan-" + ++nextMessage;
    slash.editReply = async (payload: any) => {
      slash.replies.push({ type: "editReply", payload });
      return { id: messageId };
    };
    await cmd.execute(slash);
    const payload = slash.replies.at(-1)?.payload;
    const controls = payload?.components?.[0]?.toJSON().components;
    return { slash, messageId, controls };
  };
  const click = async (customId: string, messageId: string, actor = ids[0]) => {
    const interaction = createControlInteraction("button", customId, actor, {
      guild,
      member: guild.members.cache.get(actor),
      channelId,
    });
    interaction.message = { id: messageId };
    interaction.followUp = async (payload: unknown) => {
      interaction.replies.push({ type: "followUp", payload });
    };
    await cmd.handleButtonPress(interaction);
    return interaction.replies;
  };
  try {
    game.reset();
    game.announced = true;
    game.teams.RED = ["One", "Two", "Three", "Four"].map((name, i) =>
      makePlayer(ids[i], name, 1000, i === 0)
    );
    Channels.redTeamChat = { id: channelId, guild } as any;
    await captain.roles.add(captainRole);
    const foreignSlash = await prepare(ids[1]);
    assert(!foreignSlash.controls, "Non-captain cannot prepare");
    const openSelection = createControlInteraction(
      "button",
      PLAN_OPEN_ROUTE + game.getLifecycleToken(),
      ids[0],
      { guild, member: captain, channelId }
    );
    await cmd.handleButtonPress(openSelection);
    let selection = openSelection.replies.at(-1)?.payload;
    for (let index = 0; index < 3; index++) {
      const menu = selection.components[0].toJSON().components[0];
      const choose = createControlInteraction(
        "string-select",
        menu.custom_id,
        ids[0],
        { guild, member: captain, channelId, values: [ids[index]] }
      );
      choose.editReply = async (payload: any) => {
        choose.replies.push({ type: "editReply", payload });
        return { id: "selected-plan" };
      };
      await cmd.handleSelectMenu(choose);
      selection = choose.replies.at(-1)?.payload;
      if (index === 0) {
        const replay = createControlInteraction(
          "string-select",
          menu.custom_id,
          ids[0],
          { guild, member: captain, channelId, values: [ids[index]] }
        );
        await cmd.handleSelectMenu(replay);
        assert(replay.replies[0].type === "reply", "Selection is single-use");
      }
    }
    assert(
      selection.components[0]
        .toJSON()
        .components[0].custom_id.includes("confirm"),
      "Selector reaches authoritative preview"
    );
    const selectedConfirmation = await click(
      selection.components[0].toJSON().components[0].custom_id,
      "selected-plan"
    );
    assert(
      selectedConfirmation[0].payload.content === "Plan confirmed!",
      "Selected plan confirms through same operation"
    );
    const original = await prepare();
    const confirm = original.controls[0].custom_id;
    assert(
      (await click(confirm, original.messageId, ids[1]))[0].type === "reply",
      "Foreign actor rejected"
    );
    assert(
      (await click(confirm, "wrong-message"))[0].type === "reply",
      "Wrong source message rejected"
    );
    await captain.roles.remove(captainRole);
    assert(
      (await click(confirm, original.messageId))[0].type === "followUp",
      "Lost role rejected after fresh membership read"
    );
    await captain.roles.add(captainRole);
    game.teams.RED.pop();
    assert(
      (await click(confirm, original.messageId))[0].type === "reply",
      "Changed roster invalidates preview"
    );
    const replacement = await prepare();
    const newConfirm = replacement.controls[0].custom_id;
    assert(
      (await click(confirm, original.messageId))[0].type === "reply",
      "Older preview cannot confirm replacement"
    );
    const accepted = await click(newConfirm, replacement.messageId);
    assert(
      accepted[0].payload.content === "Plan confirmed!" &&
        accepted[0].payload.embeds.length === 1 &&
        accepted[0].payload.components.length === 0,
      "Confirmed plan remains visible without active controls"
    );
    assert(
      (await click(newConfirm, replacement.messageId))[0].type === "reply",
      "Confirmation single-use"
    );
    const previousMatch = await prepare();
    game.reset();
    game.announced = true;
    assert(
      (
        await click(
          previousMatch.controls[0].custom_id,
          previousMatch.messageId
        )
      )[0].type === "reply",
      "Previous match plan cannot be confirmed"
    );
    assert(
      (await click("plan_confirm", "legacy"))[0].type === "reply",
      "Legacy control receives reopen guidance"
    );
  } finally {
    game.reset();
    Channels.redTeamChat = oldChat;
  }
});

test("Normal game panel follows result and MVP progression without adopting a later match", async () => {
  const game = CurrentGameManager.getCurrentGame();
  const oldFeed = Channels.gameFeed;
  const oldRed = Channels.redTeamChat;
  const ids = [31, 32, 33].map(snowflake);
  const { guild, organiser } = setupGuildWithMembers(ids, "ORG-PANEL");
  try {
    game.reset();
    game.announced = true;
    game.teams.RED = ids.map((id, i) =>
      makePlayer(id, "Player" + i, 1000, i === 0)
    );
    Channels.gameFeed = { guild } as any;
    Channels.redTeamChat = {
      guild,
      id: "team-chat",
      url: "https://discord.com/channels/123/456",
    } as any;
    game.tryBeginGameStart();
    game.completeGameStart();
    const customId = NORMAL_GAME_PANEL_ROUTE + game.getLifecycleToken();
    const open = async (userId: string) => {
      const interaction = createControlInteraction("button", customId, userId, {
        guild,
        channelId: "game-feed",
      });
      await openNormalGamePanel(interaction);
      return interaction.replies.at(-1)?.payload;
    };
    const field = (payload: any, name: string) =>
      payload.embeds[0].toJSON().fields.find((f: any) => f.name === name)
        ?.value;
    assert(
      field(await open(organiser.id), "Next step").includes("/winner set"),
      "Winner required"
    );
    game.gameWinner = "RED";
    const winner = await open(organiser.id);
    assert(
      field(winner, "Winner") === "Red team" &&
        !field(winner, "Next step").includes("/winner set"),
      "Existing winner progresses to end"
    );
    game.isFinished = true;
    const player = await open(ids[1]);
    assert(
      field(player, "MVP voting").includes("/mvp vote"),
      "Player sees MVP next action"
    );
    assert(
      player.components[0]
        .toJSON()
        .components.some((c: any) => c.url === Channels.redTeamChat.url),
      "Player can open own team chat"
    );
    assert(
      !game.voteMvp(ids[1], ids[2]).error,
      "Fixture accepts eligible vote"
    );
    assert(
      field(await open(ids[1]), "MVP voting").includes("recorded"),
      "Panel reflects recorded vote"
    );
    assert(
      field(await open(organiser.id), "Next step").includes("/game shutdown"),
      "Organiser can finalise"
    );
    game.endWorkflowStatus = "failed";
    assert(
      field(await open(organiser.id), "Next step").includes(
        "/game diagnostics"
      ),
      "Failed end surfaces recovery rather than shutdown"
    );
    game.reset();
    game.announced = true;
    assert(
      (await open(ids[1])).content.includes("no longer active"),
      "Old match panel rejected"
    );
  } finally {
    game.reset();
    Channels.gameFeed = oldFeed;
    Channels.redTeamChat = oldRed;
  }
});
