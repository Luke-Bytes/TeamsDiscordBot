import { test } from "../framework/test";
import { assert } from "../framework/assert";
import ClassbanCommand from "../../src/commands/ClassbanCommand";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import {
  createChatInputInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import { ConfigManager } from "../../src/ConfigManager";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import { Channels } from "../../src/Channels";
import { captainBanRow } from "../../src/commands/CaptainClassBanControls";

test("Private class ban editor is owner-bound, single-use and game-bound", async () => {
  const cmd = new ClassbanCommand();
  const game = CurrentGameManager.getCurrentGame();
  const guild = new FakeGuild();
  const captain = new FakeGuildMember("CAP");
  await captain.roles.add(ConfigManager.getConfig().roles.captainRole);
  guild.addMember(captain);
  const previousFeed = Channels.gameFeed;
  const previousRed = Channels.redTeamChat;
  try {
    game.reset();
    game.announced = true;
    game.setClassBanLimit(4);
    game.classBanMode = "shared";
    game.teams.RED = [{ discordSnowflake: "CAP", captain: true }] as any;
    Channels.gameFeed = { guild } as any;
    Channels.redTeamChat = { guild, send: async () => {} } as any;
    let editor: any;
    const replies: unknown[] = [];
    const interaction = (id: string, customId: string) => ({
      guild,
      guildId: guild.id,
      channelId: "red",
      customId,
      user: { id, tag: id },
      deferReply: async () => {},
      reply: async (payload: unknown) => {
        replies.push(payload);
      },
      editReply: async (payload: unknown) => {
        editor = payload;
      },
    });
    const open = async () => {
      await cmd.handleButtonPress(
        interaction(
          "CAP",
          (
            captainBanRow(game, "CAP").components[0].toJSON() as {
              custom_id: string;
            }
          ).custom_id
        ) as any
      );
      const menus = editor.components.flatMap((row: any) => row.components);
      return menus.find((menu: any) =>
        menu.options.some((option: any) => option.data.value === "SCOUT")
      ).data.custom_id;
    };
    const id = await open();
    const select = (user: string, customId: string) =>
      ({
        ...interaction(user, customId),
        values: ["SCOUT"],
      }) as any;
    await cmd.handleSelectMenu(select("OTHER", id));
    assert(
      game.getTotalCaptainBans() === 0,
      "Other user cannot consume editor"
    );
    await Promise.all([
      cmd.handleSelectMenu(select("CAP", id)),
      cmd.handleSelectMenu(select("CAP", id)),
    ]);
    assert(
      game.getTotalCaptainBans() === 1,
      "Concurrent duplicate selection records one ban"
    );
    const stale = await open();
    game.reset();
    game.announced = true;
    await cmd.handleSelectMenu(select("CAP", stale));
    assert(
      game.getTotalCaptainBans() === 0,
      "Old editor cannot act on replacement match"
    );
    assert(replies.length >= 2, "Rejected interactions acknowledged");
  } finally {
    Channels.gameFeed = previousFeed;
    Channels.redTeamChat = previousRed;
    game.reset();
  }
});

test("Class bans disabled returns disabled message", async () => {
  const cmd = new ClassbanCommand();
  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  game.announced = true;
  game.setClassBanLimit(0);
  const i = createChatInputInteraction("C1", { subcommand: "bans" });
  await cmd.execute(i);
  const reply = i.replies.find((r) => r.type === "reply");
  assert(
    !!reply && reply.payload?.embeds,
    "Responds with disabled message embed"
  );
});

test("Captain class ban forbids core classes in opponentOnly mode", async () => {
  const cmd = new ClassbanCommand();
  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  game.announced = true;
  game.setClassBanLimit(2);
  (game as any).classBanMode = "opponentOnly";
  const guild = new FakeGuild() as any;
  const cfg = ConfigManager.getConfig();

  const capt = new FakeGuildMember("CAP");
  await capt.roles.add(cfg.roles.captainRole);
  await capt.roles.add(cfg.roles.blueTeamRole);
  guild.addMember(capt);
  const blueCaptain = {
    discordSnowflake: "CAP",
    ignUsed: "BlueC",
    captain: true,
  } as any;
  (game as any).teams = { RED: [], BLUE: [blueCaptain], UNDECIDED: [] };

  // Try ban transporter (forbidden core)
  const origGet = (DiscordUtil as any).getGuildMember;
  (DiscordUtil as any).getGuildMember = () => capt as any;
  const i = createChatInputInteraction("CAP", {
    guild,
    member: capt as any,
    subcommand: "ban",
    channelId: cfg.channels.blueTeamChat,
    channel: {
      id: cfg.channels.blueTeamChat,
      send: async (_: any) => {},
    } as any,
    strings: { class: "transporter" },
  });
  await cmd.execute(i);
  const reply = i.replies.find((r) => r.type === "editReply");
  assert(
    !!reply && reply.payload?.embeds,
    "Responds with cannot ban core class"
  );

  // Ban scout (allowed) should be applied against opponent team
  const i2 = createChatInputInteraction("CAP", {
    guild,
    member: capt as any,
    subcommand: "ban",
    channelId: cfg.channels.blueTeamChat,
    channel: {
      id: cfg.channels.blueTeamChat,
      send: async (_: any) => {},
    } as any,
    strings: { class: "scout" },
  });
  await cmd.execute(i2);
  const redBans = game.settings.nonSharedCaptainBannedClasses.RED;
  assert(
    redBans.includes("SCOUT" as any),
    "Opponent-only ban applies to opponent team"
  );
  (DiscordUtil as any).getGuildMember = origGet;
});

test("Captain cannot ban a class already banned by organiser", async () => {
  const cmd = new ClassbanCommand();
  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  game.announced = true;
  game.setClassBanLimit(2);
  (game as any).classBanMode = "shared";
  game.settings.organiserBannedClasses = ["SCOUT" as any];

  const guild = new FakeGuild() as any;
  const cfg = ConfigManager.getConfig();

  const capt = new FakeGuildMember("CAP2");
  await capt.roles.add(cfg.roles.captainRole);
  await capt.roles.add(cfg.roles.redTeamRole);
  guild.addMember(capt);
  const redCaptain = {
    discordSnowflake: "CAP2",
    ignUsed: "RedC",
    captain: true,
  } as any;
  (game as any).teams = { RED: [redCaptain], BLUE: [], UNDECIDED: [] };

  const origGet = (DiscordUtil as any).getGuildMember;
  (DiscordUtil as any).getGuildMember = () => capt as any;
  try {
    const i = createChatInputInteraction("CAP2", {
      guild,
      member: capt as any,
      subcommand: "ban",
      channelId: cfg.channels.redTeamChat,
      channel: {
        id: cfg.channels.redTeamChat,
        send: async (_: any) => {},
      } as any,
      strings: { class: "scout" },
    });
    await cmd.execute(i);

    const reply = i.replies.find((r) => r.type === "editReply");
    assert(!!reply && reply.payload?.embeds, "Rejects already-banned class");
    assert(
      game.getTotalCaptainBans() === 0,
      "Should not consume a captain ban when organiser already banned it"
    );
    assert(
      (game.settings.sharedCaptainBannedClasses ?? []).length === 0,
      "Should not add the duplicate ban to shared captain bans"
    );
  } finally {
    (DiscordUtil as any).getGuildMember = origGet;
  }
});
