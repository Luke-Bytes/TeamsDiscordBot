import { ChannelType } from "discord.js";
import AnnouncementCommand from "../../src/commands/AnnouncementCommand";
import MissingCommand from "../../src/commands/MissingCommand";
import CaptainCommand from "../../src/commands/CaptainCommand";
import RegisterCommand from "../../src/commands/RegisterCommand";
import TeamCommand from "../../src/commands/TeamCommand";
import UnregisterCommand from "../../src/commands/UnregisterCommand";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import { ModifierSelector } from "../../src/logic/ModifierSelector";
import { ConfigManager } from "../../src/ConfigManager";
import { test } from "../framework/test";
import { assert } from "../framework/assert";
import {
  createChatInputInteraction,
  FakeGuild,
  FakeGuildMember,
  FakeVoiceChannel,
} from "../framework/mocks";

// Provide minimal TeamCommand instance dependency for commands that need it
const teamCommand = new TeamCommand();

test("AnnouncementCommand allows consecutive modifier rerolls without a cooldown", async () => {
  const cmd = new AnnouncementCommand() as any;
  const guild = new FakeGuild() as any;
  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  game.modifierMode = "randomised";
  const organiser = new FakeGuildMember("reroll-org");
  await organiser.roles.add(ConfigManager.getConfig().roles.organiserRole);
  guild.addMember(organiser);
  game.announcementPreviewMessage = { id: "reroll-preview" } as any;

  let rerolls = 0;
  const originalRunSelection = ModifierSelector.runSelection;
  const originalUpdateAnnouncementMessages = cmd.updateAnnouncementMessages;

  ModifierSelector.runSelection = (() => {
    rerolls += 1;
  }) as typeof ModifierSelector.runSelection;
  cmd.updateAnnouncementMessages = async () => {};
  cmd.initialBannedClasses = [];

  const replies: string[] = [];
  const interaction: any = {
    customId: "announcement-edit-modifiers",
    user: { id: organiser.id },
    message: game.announcementPreviewMessage,
    deferReply: async () => ({}),
    editReply: async (payload: any) => {
      replies.push(typeof payload === "string" ? payload : String(payload));
      return {};
    },
    guild,
  };

  try {
    await cmd.handleButtonPress(interaction);
    await cmd.handleButtonPress(interaction);

    assert(rerolls === 2, "Both consecutive rerolls should succeed");
    assert(
      replies.filter((r) => /Modifiers have been rerolled/i.test(r)).length ===
        2,
      "Both rerolls should return a success message"
    );
  } finally {
    ModifierSelector.runSelection = originalRunSelection;
    cmd.updateAnnouncementMessages = originalUpdateAnnouncementMessages;
    game.reset();
  }
});

test("CaptainCommand errors when used outside guild", async () => {
  const cmd = new CaptainCommand(teamCommand);
  const interaction = createChatInputInteraction("u2"); // no guild
  await cmd.execute(interaction);
  assert(interaction.replies.length > 0, "should have replied with an error");
});

test("RegisterCommand enforces registration channel or no-announcement check", async () => {
  const cmd = new RegisterCommand(teamCommand);
  const interaction = createChatInputInteraction("u3", {
    channelId: "not-registration",
  });
  await cmd.execute(interaction);
  assert(interaction.replies.length > 0, "should reply early");
});

test("UnregisterCommand enforces registration channel or no-announcement check", async () => {
  const cmd = new UnregisterCommand(teamCommand);
  const interaction = createChatInputInteraction("u5", {
    channelId: "not-registration",
  });
  await cmd.execute(interaction);
  assert(interaction.replies.length > 0, "should reply early");
});

test("/missing checks the actual channel team's roster, not players already in voice or the other team", async () => {
  const game = CurrentGameManager.getCurrentGame();
  const config = ConfigManager.getConfig();
  const guild = new FakeGuild();
  guild.addChannel(
    Object.assign(new FakeVoiceChannel(config.channels.redTeamVC, "Red"), {
      type: ChannelType.GuildVoice,
      members: new Map([["present", { id: "present" }]]),
    })
  );
  guild.addChannel(
    Object.assign(new FakeVoiceChannel(config.channels.blueTeamVC, "Blue"), {
      type: ChannelType.GuildVoice,
      members: new Map(),
    })
  );

  game.reset();
  try {
    game.teams.RED = [
      { discordSnowflake: "present" },
      { discordSnowflake: "missing-red" },
    ] as any;
    game.teams.BLUE = [{ discordSnowflake: "missing-blue" }] as any;
    const command = new MissingCommand();
    for (const [channelId, expected, other] of [
      [config.channels.redTeamChat, "missing-red", "missing-blue"],
      [config.channels.blueTeamChat, "missing-blue", "missing-red"],
    ]) {
      const interaction = createChatInputInteraction("organiser", {
        channelId,
        guild: guild as any,
      });
      await command.execute(interaction);
      const message = String(interaction.replies.at(-1)?.payload?.content);
      assert(
        message.includes(`<@${expected}>`),
        "Missing teammate is reported"
      );
      assert(
        !message.includes(`<@${other}>`) && !message.includes("<@present>"),
        "Other-team and present players are not reported"
      );
    }
  } finally {
    game.reset();
  }
});
