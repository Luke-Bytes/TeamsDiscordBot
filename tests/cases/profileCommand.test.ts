import { ApplicationCommandType, MessageFlags } from "discord.js";
import { CommandHandler } from "../../src/commands/CommandHandler";
import { SeasonService } from "../../src/database/SeasonService";
import { test } from "../framework/test";
import { assert, assertDiscordMessagePayload } from "../framework/assert";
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
import { MojangAPI } from "../../src/api/MojangAPI";

test("player context profile preserves selected subject and season in private navigation", async () => {
  const handler = new CommandHandler();
  const originalProfile = (prismaClient as any).profile;
  const originalPlayer = prismaClient.player.findUnique;
  const originalMany = prismaClient.season.findMany;
  const originalUnique = prismaClient.season.findUnique;
  const originalActive = SeasonService.getActiveSeason;
  const originalNow = Date.now;
  const originalStats = prismaClient.playerStats;
  const originalPunishment = prismaClient.playerPunishment;
  const originalParticipation = prismaClient.gameParticipation.findMany;
  const originalEvents = prismaClient.standaloneEvent.findMany;
  const originalPlayers = prismaClient.player.findMany;
  const originalTransaction = prismaClient.$transaction;
  const originalLookup = MojangAPI.lookupUsername;
  const originalFetch = globalThis.fetch;
  let now = originalNow();
  const player = {
    id: "P-target",
    discordSnowflake: "target",
    latestIGN: "Target",
    minecraftAccounts: [],
    primaryMinecraftAccount: null,
    createdAt: new Date("2024-01-01"),
  };
  const viewerPlayer = {
    ...player,
    id: "P-viewer",
    discordSnowflake: "viewer",
    latestIGN: "Viewer",
  };
  const guild = new FakeGuild();
  const viewer = guild.addMember(new FakeGuildMember("viewer"));
  const targetMember = guild.addMember(new FakeGuildMember("target"));
  Object.assign(targetMember, {
    displayAvatarURL: () => "https://example.invalid/target.png",
  });
  const opts = { guild: guild as any, channelId: "channel", member: viewer };
  let targetRead = "";
  let record: any = null;
  let sensitiveReads = 0;
  let staleTarget = false;
  let missingSeason = false;
  const privateControl = (i: any, id: string) => {
    let flags: unknown;
    const defer = i.deferReply;
    i.deferReply = async (options: any) => {
      flags = options?.flags;
      await defer(options);
    };
    i.fetchReply = async () => ({ id });
    i.editReply = async (payload: any) => {
      i.replies.push({ type: "editReply", payload });
      return { id };
    };
    i.followUp = async (payload: any) => {
      i.replies.push({ type: "followUp", payload });
    };
    i.user.displayAvatarURL = () => "https://example.invalid/viewer.png";
    i.client = { users: { cache: new Map(), fetch: async () => targetMember } };
    return () => flags;
  };
  try {
    Date.now = () => now;
    (prismaClient as any).profile = { findUnique: async () => null };
    (prismaClient.player as any).findUnique = async ({ where }: any) => {
      targetRead = where.discordSnowflake ?? where.id;
      if (
        targetRead === viewerPlayer.discordSnowflake ||
        targetRead === viewerPlayer.id
      )
        return viewerPlayer;
      if (targetRead !== player.discordSnowflake && targetRead !== player.id)
        return null;
      if (
        where.discordSnowflake &&
        where.discordSnowflake !== player.discordSnowflake
      )
        return null;
      return staleTarget
        ? { ...player, discordSnowflake: "substituted" }
        : player;
    };
    (prismaClient.season as any).findMany = async () =>
      Array.from({ length: 26 }, (_, index) => ({
        number: 26 - index,
        type: "RANKED",
      }));
    (prismaClient.season as any).findUnique = async ({ where }: any) =>
      missingSeason
        ? null
        : {
            number: where.number,
            id: `season-${where.number}`,
            type: "RANKED",
          };
    (SeasonService as any).getActiveSeason = async () => ({ number: 26 });
    (prismaClient as any).playerStats = {
      findUnique: async ({ where }: any) => {
        assert(
          where.playerId_seasonId.playerId === player.id &&
            where.playerId_seasonId.seasonId === "season-3",
          "Actual stats query keeps target and historical season"
        );
        return {
          elo: 1234,
          wins: 7,
          losses: 2,
          winStreak: 1,
          loseStreak: 0,
          biggestWinStreak: 3,
          biggestLosingStreak: 2,
        };
      },
      count: async () => 2,
    };
    globalThis.fetch = async () => new Response(null, { status: 503 });
    (prismaClient as any).$transaction = async (work: any) =>
      work({
        gameParticipation: {
          findMany: async ({ where }: any) => {
            assert(
              where.playerId === player.id &&
                where.seasonId === "season-3" &&
                where.game.finished,
              "Actual history query keeps target and season"
            );
            if (where.game.OR) return [];
            return [
              {
                gameId: "historical-match",
                ignUsed: "Target",
                team: "RED",
                captain: false,
                mvp: false,
                game: {
                  endTime: new Date("2025-01-01T19:00:00Z"),
                  startTime: new Date("2025-01-01T18:00:00Z"),
                  settings: { map: "DUELSTAL" },
                  winner: "RED",
                  type: "DRAFT",
                  doubleElo: false,
                  eloRated: true,
                  organiserNoElo: false,
                  unratedReason: null,
                  scenarioId: null,
                },
              },
            ];
          },
        },
        eloHistory: {
          findMany: async ({ where }: any) => {
            assert(
              where.playerId === player.id && where.seasonId === "season-3",
              "Exact Elo history scope"
            );
            return [{ gameId: "historical-match", elo: 1234 }];
          },
        },
      });
    (prismaClient as any).playerPunishment = {
      findMany: async ({ where }: any) => {
        sensitiveReads++;
        assert(
          where.playerId === player.id,
          "Moderation reads exact selected player"
        );
        return record ? [record] : [];
      },
      findFirst: async ({ where }: any) => {
        assert(
          where.playerId === player.id,
          "Punishment operation binds exact target"
        );
        return record;
      },
      create: async ({ data }: any) => {
        assert(!record, "Only one saved punishment");
        record = { id: "synthetic-punishment", ...data };
        return record;
      },
    };
    (prismaClient.gameParticipation as any).findMany = async ({
      where,
    }: any) => {
      assert(where.playerId === player.id, "Review match evidence target");
      return [];
    };
    (prismaClient.standaloneEvent as any).findMany = async ({ where }: any) => {
      assert(where.guildId === guild.id, "Review event evidence guild");
      return [];
    };
    (prismaClient.player as any).findMany = async () => [];
    MojangAPI.lookupUsername = async () => ({ status: "unavailable" });
    assert(
      handler.profileContextCommand.data.toJSON().type ===
        ApplicationCommandType.User,
      "User context builder"
    );
    const ownProfile = createChatInputInteraction("viewer", opts) as any;
    ownProfile.targetId = "viewer";
    ownProfile.isUserContextMenuCommand = () => true;
    await handler.profileContextCommand.execute(ownProfile);
    assert(
      ownProfile.replies[0].payload.embeds[0].toJSON().title.includes("Viewer"),
      "Initial player profile"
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
    for (const i of [ownProfile, request, foreign, open])
      for (const r of i.replies) assertDiscordMessagePayload(r.payload);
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
    const statsFlags = privateControl(click, "stats-report");
    await handler.profileCommand.handleButtonPress(click);
    const stats = click.replies.at(-1)?.payload;
    assertDiscordMessagePayload(stats);
    assert(
      statsFlags() === MessageFlags.Ephemeral,
      "Statistics opens privately"
    );
    assert(
      stats.embeds[0]
        .toJSON()
        .fields.some((f: any) => f.name === "Player" && f.value === "Target"),
      "Real statistics reports selected player"
    );
    assert(
      stats.embeds[0].toJSON().footer.text.includes("Season 3"),
      "Real statistics reports selected season"
    );
    const history = createControlInteraction(
      "button",
      menu[0].components[2].custom_id,
      "viewer",
      opts
    );
    history.message.id = "menu";
    const historyFlags = privateControl(history, "history-report");
    now += 600;
    await handler.profileCommand.handleButtonPress(history);
    assert(
      historyFlags() === MessageFlags.Ephemeral,
      "History opens privately"
    );
    assert(
      history.replies.at(-1)?.payload.embeds[0].toJSON().footer.text ===
        "Match 1 of 1 · Season 3",
      "Actual history report uses selected season"
    );
    for (const r of history.replies) assertDiscordMessagePayload(r.payload);
    handler.historyCommand.removeMessageSession("history-report");
    staleTarget = true;
    const substituted = createControlInteraction(
      "button",
      menu[0].components[0].custom_id,
      "viewer",
      opts
    );
    substituted.message.id = "menu";
    now += 600;
    await handler.profileCommand.handleButtonPress(substituted);
    assert(
      String(substituted.replies.at(-1)?.payload).includes(
        "no longer available"
      ),
      "Substituted identity rejected"
    );
    staleTarget = false;
    missingSeason = true;
    const missing = createControlInteraction(
      "button",
      menu[0].components[0].custom_id,
      "viewer",
      opts
    );
    missing.message.id = "menu";
    now += 600;
    await handler.profileCommand.handleButtonPress(missing);
    assert(
      String(missing.replies.at(-1)?.payload).includes(
        "season is no longer available"
      ),
      "Removed season rejected"
    );
    missingSeason = false;

    // The independent native review entry, not a privilege-bearing navigation button.
    const reviewRequest = () => {
      const i = createChatInputInteraction("viewer", opts) as any;
      i.targetId = player.discordSnowflake;
      i.isUserContextMenuCommand = () => true;
      return i;
    };
    const denied = reviewRequest();
    await handler.reviewContextCommand.execute(denied);
    assert(
      denied.replies[0].payload.flags === MessageFlags.Ephemeral &&
        sensitiveReads === 0,
      "Ordinary exploration confers no review authority"
    );
    const organiserRole = ConfigManager.getConfig().roles.organiserRole;
    await viewer.roles.add(organiserRole);
    const review = reviewRequest();
    const reviewFlags = privateControl(review, "review");
    await handler.reviewContextCommand.execute(review);
    const reviewPayload = review.replies.at(-1)?.payload;
    assertDiscordMessagePayload(reviewPayload);
    assert(
      reviewFlags() === MessageFlags.Ephemeral &&
        reviewPayload.embeds[0]
          .toJSON()
          .fields.some(
            (f: any) =>
              f.name === "Identity" && f.value.includes(player.discordSnowflake)
          ),
      "Private review of exact selected player"
    );
    const button = (payload: any, label: string) =>
      payload.components
        .flatMap((r: any) => r.toJSON().components)
        .find((b: any) => b.label === label).custom_id;
    const manage = createControlInteraction(
      "button",
      button(reviewPayload, "Manage punishments"),
      "viewer",
      opts
    );
    manage.message.id = "review";
    const manageFlags = privateControl(manage, "punishment-menu");
    await handler.modCheckCommand.handleButtonPress(manage);
    assert(
      manageFlags() === MessageFlags.Ephemeral,
      "Punishment menu is private"
    );
    const add = createControlInteraction(
      "button",
      button(manage.replies.at(-1)?.payload, "Add punishment"),
      "viewer",
      opts
    );
    add.message.id = "punishment-menu";
    await handler.modCheckCommand.handleButtonPress(add);
    const modal = add.replies.at(-1)?.payload.toJSON();
    const submit = createControlInteraction(
      "modal",
      modal.custom_id,
      "viewer",
      { ...opts, fields: { reason: "Synthetic review reason", duration: "7d" } }
    );
    submit.message.id = "punishment-menu";
    const submitFlags = privateControl(submit, "punishment-confirmation");
    await handler.modCheckCommand.handleModalSubmit(submit);
    const preview = submit.replies.at(-1)?.payload;
    assert(
      submitFlags() === MessageFlags.Ephemeral &&
        preview.embeds[0]
          .toJSON()
          .description.includes(player.discordSnowflake) &&
        !record,
      "Private exact-target review before durable mutation"
    );
    const confirm = createControlInteraction(
      "button",
      button(preview, "Confirm change"),
      "viewer",
      opts
    );
    confirm.message.id = "punishment-confirmation";
    privateControl(confirm, "punishment-confirmation");
    await handler.modCheckCommand.handleButtonPress(confirm);
    assert(
      record?.playerId === player.id &&
        record.reasons[0] === "Synthetic review reason" &&
        record.strikeCount === 1,
      "Authoritative punishment saved for the selected player only"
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
    (prismaClient as any).playerStats = originalStats;
    (prismaClient as any).playerPunishment = originalPunishment;
    prismaClient.gameParticipation.findMany = originalParticipation;
    prismaClient.standaloneEvent.findMany = originalEvents;
    prismaClient.player.findMany = originalPlayers;
    prismaClient.$transaction = originalTransaction;
    MojangAPI.lookupUsername = originalLookup;
    globalThis.fetch = originalFetch;
    handler.historyCommand.removeMessageSession("history-report");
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
