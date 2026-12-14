import { ApplicationCommandType, MessageFlags } from "discord.js";
import { CommandHandler } from "../../src/commands/CommandHandler";
import { SeasonService } from "../../src/database/SeasonService";
import { test } from "../framework/test";
import { assert } from "../framework/assert";
import ProfileCommand from "../../src/commands/ProfileCommand";
import ProfileEditCommand from "../../src/commands/ProfileEditCommand";
import {
  createChatInputInteraction,
  createControlInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import { PrismaUtils } from "../../src/util/PrismaUtils";
import { prismaClient } from "../../src/database/prismaClient";
import { ConfigManager } from "../../src/ConfigManager";

test("player context profile preserves selected subject and season in private navigation", async () => {
  const handler = new CommandHandler();
  const originalProfile = (prismaClient as any).profile;
  const originalPlayer = prismaClient.player.findUnique;
  const originalMany = prismaClient.season.findMany;
  const originalUnique = prismaClient.season.findUnique;
  const originalActive = SeasonService.getActiveSeason;
  const originalNow = Date.now;
  let now = originalNow();
  const player = {
    id: "P-target",
    discordSnowflake: "target",
    latestIGN: "Target",
  };
  const opts = { guild: { id: "guild" } as any, channelId: "channel" };
  let targetRead = "";
  let report: any[] | undefined;
  try {
    Date.now = () => now;
    (prismaClient as any).profile = { findUnique: async () => null };
    (prismaClient.player as any).findUnique = async ({ where }: any) => {
      targetRead = where.discordSnowflake ?? where.id;
      return targetRead === player.discordSnowflake || targetRead === player.id
        ? player
        : null;
    };
    (prismaClient.season as any).findMany = async () =>
      Array.from({ length: 26 }, (_, index) => ({
        number: 26 - index,
        type: "RANKED",
      }));
    (prismaClient.season as any).findUnique = async ({ where }: any) => ({
      number: where.number,
    });
    (SeasonService as any).getActiveSeason = async () => ({ number: 26 });
    (handler.statsCommand as any).open = async (...args: any[]) => {
      report = args;
    };
    assert(
      handler.profileContextCommand.data.toJSON().type ===
        ApplicationCommandType.User,
      "User context builder"
    );
    const request = createChatInputInteraction("viewer", opts) as any;
    Object.assign(request, {
      targetId: "target",
      isUserContextMenuCommand: () => true,
    });
    await handler.profileContextCommand.execute(request);
    assert(
      targetRead === "target",
      "Context resolves exact selected Discord user"
    );
    const entry =
      request.replies[0].payload.components[0].toJSON().components[0].custom_id;
    const foreign = createControlInteraction("button", entry, "foreign", opts);
    await handler.profileCommand.handleButtonPress(foreign);
    assert(
      foreign.replies[0].payload.flags === MessageFlags.Ephemeral,
      "Foreign click rejected privately"
    );
    const open = createControlInteraction("button", entry, "viewer", opts);
    open.fetchReply = async () => ({ id: "menu" });
    await handler.profileCommand.handleButtonPress(open);
    const menu = open.replies
      .find((r: any) => r.type === "editReply")
      .payload.components.map((r: any) => r.toJSON());
    const select = menu[2].components[0];
    assert(
      select.options.length === 25 && menu.length === 4,
      "Season selection is paginated"
    );
    assert(
      !menu[0].components.some((b: any) => b.label === "Edit profile"),
      "Viewer cannot edit subject"
    );
    const hidden = createControlInteraction(
      "string-select",
      select.custom_id,
      "viewer",
      { ...opts, values: ["1"] }
    );
    hidden.message.id = "menu";
    now += 600;
    await handler.profileCommand.handleSelectMenu(hidden);
    assert(
      hidden.replies[0].payload.flags === MessageFlags.Ephemeral,
      "Season outside displayed page rejected"
    );
    const selected = createControlInteraction(
      "string-select",
      select.custom_id,
      "viewer",
      { ...opts, values: ["3"] }
    );
    selected.message.id = "menu";
    now += 600;
    await handler.profileCommand.handleSelectMenu(selected);
    const click = createControlInteraction(
      "button",
      menu[0].components[0].custom_id,
      "viewer",
      opts
    );
    click.message.id = "menu";
    now += 600;
    await handler.profileCommand.handleButtonPress(click);
    assert(
      report?.[1]?.id === player.id &&
        report?.[2] === 3 &&
        report?.[4] === true,
      "Report uses selected subject, season and privacy"
    );
    now += 16 * 60_000;
    const expired = createControlInteraction(
      "button",
      menu[0].components[0].custom_id,
      "viewer",
      opts
    );
    expired.message.id = "menu";
    await handler.profileCommand.handleButtonPress(expired);
    assert(
      expired.replies[0].payload.flags === MessageFlags.Ephemeral,
      "Expired navigation rejected"
    );
    const unlinked = createChatInputInteraction("viewer", opts) as any;
    Object.assign(unlinked, {
      targetId: "unlinked",
      isUserContextMenuCommand: () => true,
    });
    await handler.profileContextCommand.execute(unlinked);
    assert(
      unlinked.replies[0].payload.flags === MessageFlags.Ephemeral &&
        unlinked.replies[0].payload.content.includes("/register"),
      "Unlinked target has private guidance"
    );
  } finally {
    Date.now = originalNow;
    (prismaClient as any).profile = originalProfile;
    (prismaClient.player as any).findUnique = originalPlayer;
    (prismaClient.season as any).findMany = originalMany;
    (prismaClient.season as any).findUnique = originalUnique;
    SeasonService.getActiveSeason = originalActive;
  }
});

test("/profilecreate denied outside bot commands channel", async () => {
  const cmd = new ProfileEditCommand();
  const i = createChatInputInteraction("U2", { channelId: "not-bot" }) as any;
  i.inGuild = () => true;
  i.guild = new FakeGuild();
  await cmd.execute(i);
  const reply = i.replies.find((r: any) => r.type === "reply");
  assert(
    !!reply && /bot commands/i.test(String(reply.payload?.content)),
    "Blocked outside bot commands"
  );
});

test("/profilecreate saves a section and /profile shows it", async () => {
  const edit = new ProfileEditCommand();
  const view = new ProfileCommand();
  const origFind = (PrismaUtils as any).findPlayer;
  const origProfile = (prismaClient as any).profile;
  const store: any = {};
  const cfg = ConfigManager.getConfig();

  try {
    (PrismaUtils as any).findPlayer = async (_id: string) => ({
      id: "P3",
      discordSnowflake: "U3",
      latestIGN: "PlayerThree",
    });
    (prismaClient as any).profile = {
      findUnique: async ({ where }: any) => store[where.playerId] ?? null,
      upsert: async ({ where, update, create }: any) => {
        store[where.playerId] = {
          ...(store[where.playerId] ?? {}),
          ...create,
          ...update,
        };
        return store[where.playerId];
      },
    };

    const guild = new FakeGuild() as any;
    const member = new FakeGuildMember("U3") as any;
    guild.addMember(member);

    const i = createChatInputInteraction("U3", {
      guild,
      channelId: cfg.channels.botCommands,
    }) as any;
    i.inGuild = () => true;
    i.guild = guild;
    i.user.username = "UserThree";

    await edit.execute(i);

    const selectInteraction: any = {
      customId: "profile-select:pronouns",
      user: { id: "U3" },
      values: ["HE_HIM"],
      update: async (_payload: any) => ({}),
    };
    await edit.handleSelectMenu!(selectInteraction);

    const v = createChatInputInteraction("U3", {
      strings: { name: "PlayerThree" },
    });
    await view.execute(v as any);
    const reply = v.replies.find((r: any) => r.type === "reply");
    const fields = reply?.payload?.embeds?.[0]?.data?.fields ?? [];
    const pronouns = fields.find((f: any) => f.name === "Pronouns");
    assert(!!pronouns, "Pronouns saved and displayed");
  } finally {
    (PrismaUtils as any).findPlayer = origFind;
    (prismaClient as any).profile = origProfile;
  }
});

test("/profilecreate clear removes section", async () => {
  const edit = new ProfileEditCommand();
  const origFind = (PrismaUtils as any).findPlayer;
  const origProfile = (prismaClient as any).profile;
  const store: any = {
    P4: { pronouns: "SHE_HER" },
  };
  const cfg = ConfigManager.getConfig();

  try {
    (PrismaUtils as any).findPlayer = async (_id: string) => ({
      id: "P4",
      discordSnowflake: "U4",
      latestIGN: "PlayerFour",
    });
    (prismaClient as any).profile = {
      findUnique: async ({ where }: any) => store[where.playerId] ?? null,
      upsert: async ({ where, update, create }: any) => {
        store[where.playerId] = {
          ...(store[where.playerId] ?? {}),
          ...create,
          ...update,
        };
        return store[where.playerId];
      },
    };

    const guild = new FakeGuild() as any;
    const member = new FakeGuildMember("U4") as any;
    guild.addMember(member);

    const i = createChatInputInteraction("U4", {
      guild,
      channelId: cfg.channels.botCommands,
    }) as any;
    i.inGuild = () => true;
    i.guild = guild;
    i.user.username = "UserFour";

    await edit.execute(i);

    const clearInteraction: any = {
      customId: "profile-clear:pronouns",
      user: { id: "U4" },
      update: async (_payload: any) => ({}),
    };
    await edit.handleButtonPress(clearInteraction);

    assert(store.P4.pronouns === null, "Pronouns cleared");
  } finally {
    (PrismaUtils as any).findPlayer = origFind;
    (prismaClient as any).profile = origProfile;
  }
});

test("/profilecreate blocks duplicate session", async () => {
  const edit = new ProfileEditCommand();
  const origFind = (PrismaUtils as any).findPlayer;
  const origProfile = (prismaClient as any).profile;
  const cfg = ConfigManager.getConfig();

  try {
    (PrismaUtils as any).findPlayer = async (_id: string) => ({
      id: "P5",
      discordSnowflake: "U5",
      latestIGN: "PlayerFive",
    });
    (prismaClient as any).profile = {
      findUnique: async () => null,
      upsert: async () => ({}),
    };

    const guild = new FakeGuild() as any;
    const member = new FakeGuildMember("U5") as any;
    guild.addMember(member);

    const i1 = createChatInputInteraction("U5", {
      guild,
      channelId: cfg.channels.botCommands,
    }) as any;
    i1.inGuild = () => true;
    i1.guild = guild;
    i1.user.username = "UserFive";

    const i2 = createChatInputInteraction("U5", {
      guild,
      channelId: cfg.channels.botCommands,
    }) as any;
    i2.inGuild = () => true;
    i2.guild = guild;
    i2.user.username = "UserFive";

    await edit.execute(i1);
    await edit.execute(i2);

    const reply = i2.replies.find((r: any) => r.type === "reply");
    assert(
      reply?.payload?.flags === MessageFlags.Ephemeral,
      "Duplicate session reply should be ephemeral"
    );
  } finally {
    (PrismaUtils as any).findPlayer = origFind;
    (prismaClient as any).profile = origProfile;
  }
});

test("/profilecreate titles are locked by default", async () => {
  const edit = new ProfileEditCommand();
  const origFind = (PrismaUtils as any).findPlayer;
  const origProfile = (prismaClient as any).profile;
  const cfg = ConfigManager.getConfig();

  try {
    (PrismaUtils as any).findPlayer = async (_id: string) => ({
      id: "P6",
      discordSnowflake: "U6",
      latestIGN: "PlayerSix",
    });
    (prismaClient as any).profile = {
      findUnique: async () => null,
      upsert: async () => ({}),
    };

    const guild = new FakeGuild() as any;
    const member = new FakeGuildMember("U6") as any;
    guild.addMember(member);

    const i = createChatInputInteraction("U6", {
      guild,
      channelId: cfg.channels.botCommands,
    }) as any;
    i.inGuild = () => true;
    i.guild = guild;
    i.user.username = "UserSix";

    await edit.execute(i);

    const buttonInteraction: any = {
      customId: "profile-edit:title",
      user: { id: "U6" },
      update: async (payload: any) => {
        buttonInteraction.payload = payload;
        return {};
      },
    };
    await edit.handleButtonPress!(buttonInteraction);

    const menu = buttonInteraction.payload?.components?.[0]?.components?.[0];
    assert(menu?.disabled === true, "Title select menu is disabled by default");
  } finally {
    (PrismaUtils as any).findPlayer = origFind;
    (prismaClient as any).profile = origProfile;
  }
});

test("/profile lets only the account owner opt out of automatic nicknames", async () => {
  const cmd = new ProfileCommand();
  const originalFind = (PrismaUtils as any).findPlayer;
  const originalProfile = (prismaClient as any).profile;
  const player = {
    id: "P-nickname",
    discordSnowflake: "U-nickname",
    latestIGN: "InGameName",
  };
  let profile: any = null;
  let writes = 0;

  try {
    (PrismaUtils as any).findPlayer = async (id: string) =>
      id === player.discordSnowflake ? player : null;
    (prismaClient as any).profile = {
      findUnique: async () => profile,
      upsert: async ({ update, create }: any) => {
        writes++;
        profile = profile ? { ...profile, ...update } : { ...create };
        return profile;
      },
    };

    const view = createChatInputInteraction(player.discordSnowflake);
    await cmd.execute(view);
    const first = view.replies.find((entry) => entry.type === "reply")?.payload;
    const initialButton = first.components[0].toJSON().components[0].custom_id;
    assert(
      initialButton === "profile-nickname:disable:P-nickname",
      "Default-on setting is visible on own profile"
    );
    assert(
      profile === null && writes === 0,
      "Viewing a profile does not create one"
    );

    const denied: any = {
      customId: initialButton,
      user: { id: "different-user" },
      reply: async (response: any) => {
        denied.response = response;
      },
    };
    await cmd.handleButtonPress(denied);
    assert(
      writes === 0 && denied.response?.flags === MessageFlags.Ephemeral,
      "Other users cannot change the owner's preference"
    );

    const click: any = {
      customId: initialButton,
      user: { id: player.discordSnowflake },
      message: { embeds: first.embeds },
      update: async (response: any) => {
        click.updated = response;
      },
    };
    await cmd.handleButtonPress(click);
    assert(
      profile?.autoNickname === false &&
        profile?.playerId === player.id &&
        writes === 1,
      "Opt-out creates the minimal optional Profile record"
    );
    assert(
      click.updated.embeds[0].data.fields.some(
        (field: any) =>
          field.name === "Automatic nickname" && /Off/.test(field.value)
      ),
      "Profile confirms auto nickname is off"
    );

    // Existing profile fields must be preserved by preference changes.
    profile.preferredName = "CustomName";
    const enable: any = {
      customId: click.updated.components[0].toJSON().components[0].custom_id,
      user: { id: player.discordSnowflake },
      message: { embeds: click.updated.embeds },
      update: async (response: any) => {
        enable.updated = response;
      },
    };
    await cmd.handleButtonPress(enable);
    assert(
      profile.autoNickname === true &&
        profile.preferredName === "CustomName" &&
        writes === 2,
      "Owner can re-enable without overwriting other profile data"
    );

    // Older profiles with no saved preference also behave as enabled.
    profile = { playerId: player.id, preferredName: "Legacy" };
    const legacyView = createChatInputInteraction(player.discordSnowflake);
    await cmd.execute(legacyView);
    const legacyButton = legacyView.replies
      .find((entry) => entry.type === "reply")
      ?.payload?.components[0].toJSON().components[0].custom_id;
    assert(
      legacyButton === "profile-nickname:disable:P-nickname",
      "Profiles without the new preference default to enabled"
    );

    const anotherViewer = createChatInputInteraction("someone-else", {
      strings: { name: "InGameName" },
    });
    (PrismaUtils as any).findPlayer = async (id: string) =>
      id === "InGameName" || id === player.discordSnowflake ? player : null;
    await cmd.execute(anotherViewer);
    const publicView = anotherViewer.replies.find(
      (entry) => entry.type === "reply"
    )?.payload;
    assert(
      publicView.components.length === 0,
      "Other people's profile views have no preference controls"
    );
  } finally {
    (PrismaUtils as any).findPlayer = originalFind;
    (prismaClient as any).profile = originalProfile;
  }
});
