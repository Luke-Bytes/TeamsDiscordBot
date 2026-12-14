import { CommandHandler } from "../../src/commands/CommandHandler";
import VcCommand from "../../src/commands/VcCommand";
import { prismaClient } from "../../src/database/prismaClient";
import { TempVoiceChannelManager } from "../../src/logic/TempVoiceChannelManager";
import { ConfigManager } from "../../src/ConfigManager";
import { InteractionGuard } from "../../src/util/InteractionGuard";
import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  createChatInputInteraction,
  createControlInteraction,
  FakeGuild,
  FakeGuildMember,
  FakeVoiceChannel,
} from "../framework/mocks";
import { ApplicationCommandOptionType } from "discord.js";

type StoreRecord = {
  id: string;
  guildId: string;
  channelId: string;
  ownerId: string;
  categoryId: string;
  name: string;
  createdAt: Date;
  expiresAt: Date;
  autoLockAt?: Date | null;
  locked: boolean;
  invitedUserIds: string[];
};

function configureChannels() {
  const config = ConfigManager.getConfig();
  config.channels.botCommands = "bot-commands";
  config.channels.temporaryVoiceCategory = "temp-category";
  config.roles.organiserRole = "organiser";
}

function setupTempStore(initial: StoreRecord[] = []) {
  const records = new Map(initial.map((record) => [record.channelId, record]));
  const originalTemp = (prismaClient as any).temporaryVoiceChannel;
  const originalPlayer = (prismaClient as any).player;
  const players = new Map<string, { discordSnowflake: string }>();

  (prismaClient as any).temporaryVoiceChannel = {
    findFirst: async ({ where }: any) =>
      Array.from(records.values()).find((record) =>
        Object.entries(where).every(
          ([key, value]) => record[key as keyof StoreRecord] === value
        )
      ) ?? null,
    findMany: async () => Array.from(records.values()),
    create: async ({ data }: any) => {
      const record = { ...data, id: `record-${records.size + 1}` };
      records.set(record.channelId, record);
      return record;
    },
    update: async ({ where, data }: any) => {
      const record = records.get(where.channelId);
      if (!record) throw new Error("record not found");
      const updated = { ...record, ...data };
      records.set(updated.channelId, updated);
      return updated;
    },
    delete: async ({ where }: any) => {
      const record = records.get(where.channelId);
      if (!record) throw new Error("record not found");
      records.delete(where.channelId);
      return record;
    },
  };

  (prismaClient as any).player = {
    ...originalPlayer,
    findFirst: async ({ where }: any) => {
      const identifier = where.OR[0].discordSnowflake;
      const latestIgn = where.OR[1].latestIGN.equals.toLowerCase();
      return players.get(identifier) ?? players.get(latestIgn) ?? null;
    },
  };

  return {
    records,
    players,
    restore: () => {
      (prismaClient as any).temporaryVoiceChannel = originalTemp;
      (prismaClient as any).player = originalPlayer;
    },
  };
}

function interaction(
  userId: string,
  options: Parameters<typeof createChatInputInteraction>[1]
) {
  return createChatInputInteraction(userId, {
    commandName: "vc",
    channelId: "bot-commands",
    ...options,
  });
}

test("Command registration includes /vc", async () => {
  const handler = new CommandHandler();
  handler.loadCommands();
  assert(
    handler.commands.some((command) => command.name === "vc"),
    "vc command should be loaded"
  );
});

test("/vc rejects usage outside botCommands", async () => {
  configureChannels();
  const cmd = new VcCommand();
  const guild = new FakeGuild() as any;
  const i = createChatInputInteraction("111111111111111111", {
    commandName: "vc",
    subcommand: "info",
    channelId: "elsewhere",
    guild,
  });

  await cmd.execute(i);
  assert(
    /bot commands channel/i.test(i.replies[0].payload.content),
    "should reject outside configured botCommands channel"
  );
});

test("/vc unsafe channel names are blocked by InteractionGuard", async () => {
  const guard = new InteractionGuard();
  const i = interaction("111111111111111111", {
    subcommand: "create",
  }) as any;
  i.options.data = [
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: "create",
      options: [
        {
          type: ApplicationCommandOptionType.String,
          name: "name",
          value: "@everyone temp",
        },
      ],
    },
  ];

  const ok = await guard.checkInputSafety(i);
  assert(!ok, "unsafe name should be blocked by existing guard");
});

test("/vc create enforces one channel per user and stores category plus 12h expiry", async () => {
  configureChannels();
  const store = setupTempStore();
  const cmd = new VcCommand();
  const guild = new FakeGuild() as any;

  try {
    const createdAt = Date.now();
    const i = interaction("111111111111111111", {
      subcommand: "create",
      guild,
      strings: { name: "My Squad" },
      integers: { "user-limit": 6, "auto-lock-minutes": 30 },
      booleans: { private: true },
    });
    await cmd.execute(i);

    const record = Array.from(store.records.values())[0];
    assertEqual(
      record.categoryId,
      "temp-category",
      "category should be stored"
    );
    assertEqual(record.name, "my-squad", "channel name should be normalized");
    assertEqual(record.locked, true, "private channel should start locked");
    const channel = guild.channels.cache.get("vc-1") as FakeVoiceChannel;
    assert(
      channel.permissionOverwrites.cache.has("111111111111111111"),
      "private channel should explicitly allow the owner"
    );
    assert(
      record.expiresAt.getTime() - createdAt <=
        TempVoiceChannelManager.expiryMs + 1000,
      "expiry should be 12h from creation"
    );
    assertEqual(
      cmd.manager.getScheduledExpiryDelay(record.channelId)! > 0,
      true,
      "expiry should be scheduled"
    );

    const second = interaction("111111111111111111", {
      subcommand: "create",
      guild,
      strings: { name: "Another" },
    });
    await cmd.execute(second);
    assert(
      /already own/i.test(second.replies[0].payload.content),
      "second create should be rejected"
    );
  } finally {
    store.restore();
  }
});

test("/vc delete removes channel and DB record", async () => {
  configureChannels();
  const store = setupTempStore();
  const cmd = new VcCommand();
  const guild = new FakeGuild() as any;

  try {
    const create = interaction("111111111111111111", {
      subcommand: "create",
      guild,
      strings: { name: "Delete Me" },
    });
    await cmd.execute(create);
    const channel = guild.channels.cache.get("vc-1") as FakeVoiceChannel;

    const del = interaction("111111111111111111", {
      subcommand: "delete",
      guild,
    });
    await cmd.execute(del);

    assert(channel.deleted, "Discord channel should be deleted");
    assertEqual(store.records.size, 0, "record should be deleted");
  } finally {
    store.restore();
  }
});

test("/vc lock and unlock update @everyone connect overwrite", async () => {
  configureChannels();
  const store = setupTempStore();
  const cmd = new VcCommand();
  const guild = new FakeGuild() as any;

  try {
    await cmd.execute(
      interaction("111111111111111111", {
        subcommand: "create",
        guild,
        strings: { name: "Lock Test" },
      })
    );
    const channel = guild.channels.cache.get("vc-1") as FakeVoiceChannel;

    await cmd.execute(
      interaction("111111111111111111", { subcommand: "lock", guild })
    );
    assertEqual(
      channel.permissionOverwrites.cache.get(guild.id).Connect,
      false,
      "lock should deny connect"
    );

    await cmd.execute(
      interaction("111111111111111111", { subcommand: "unlock", guild })
    );
    assertEqual(
      channel.permissionOverwrites.cache.get(guild.id).Connect,
      null,
      "unlock should remove connect deny"
    );
  } finally {
    store.restore();
  }
});

test("/vc add resolves mentions, IDs, and latest IGNs", async () => {
  configureChannels();
  const store = setupTempStore();
  const cmd = new VcCommand();
  const guild = new FakeGuild() as any;
  store.players.set("steve", { discordSnowflake: "333333333333333333" });
  for (const id of [
    "222222222222222222",
    "333333333333333333",
    "444444444444444444",
  ])
    guild.addMember(new FakeGuildMember(id));

  try {
    await cmd.execute(
      interaction("111111111111111111", {
        subcommand: "create",
        guild,
        strings: { name: "Invite Test" },
      })
    );
    const addInteraction = interaction("111111111111111111", {
      subcommand: "add",
      guild,
      strings: {
        users: "<@222222222222222222> 444444444444444444 Steve missing-player",
      },
    });
    await cmd.execute(addInteraction);

    const record = Array.from(store.records.values())[0];
    assert(
      record.invitedUserIds.includes("222222222222222222"),
      "mention should resolve"
    );
    assert(
      record.invitedUserIds.includes("444444444444444444"),
      "raw ID should resolve"
    );
    assert(
      record.invitedUserIds.includes("333333333333333333"),
      "latest IGN should resolve"
    );
    assert(
      /missing-player/i.test(addInteraction.replies[0].payload.content),
      "unresolved user should be reported"
    );
  } finally {
    store.restore();
  }
});

test("/vc remove updates overwrites and disconnects users in the temp VC", async () => {
  configureChannels();
  const store = setupTempStore();
  const cmd = new VcCommand();
  const guild = new FakeGuild() as any;
  const member = guild.addMember(
    new FakeGuildMember("222222222222222222") as any
  ) as any;

  try {
    await cmd.execute(
      interaction("111111111111111111", {
        subcommand: "create",
        guild,
        strings: { name: "Remove Test" },
      })
    );
    await cmd.execute(
      interaction("111111111111111111", {
        subcommand: "add",
        guild,
        strings: { users: "222222222222222222" },
      })
    );
    member.voice.channelId = "vc-1";

    await cmd.execute(
      interaction("111111111111111111", {
        subcommand: "remove",
        guild,
        strings: { users: "222222222222222222" },
      })
    );

    const channel = guild.channels.cache.get("vc-1") as FakeVoiceChannel;
    const record = Array.from(store.records.values())[0];
    assert(
      !record.invitedUserIds.includes("222222222222222222"),
      "removed user should leave invited list"
    );
    assert(
      channel.permissionOverwrites.cache.get("222222222222222222").Connect ===
        false,
      "removed user should be denied reconnecting"
    );
    assertEqual(member.voice.channelId, null, "member should be disconnected");
  } finally {
    store.restore();
  }
});

test("startup recovery deletes expired channels and reschedules active ones", async () => {
  configureChannels();
  const expired: StoreRecord = {
    id: "expired",
    guildId: "guild-1",
    channelId: "expired-vc",
    ownerId: "111111111111111111",
    categoryId: "temp-category",
    name: "expired",
    createdAt: new Date(Date.now() - 20 * 60 * 60 * 1000),
    expiresAt: new Date(Date.now() - 1_000),
    autoLockAt: null,
    locked: false,
    invitedUserIds: [],
  };
  const active: StoreRecord = {
    id: "active",
    guildId: "guild-1",
    channelId: "active-vc",
    ownerId: "222222222222222222",
    categoryId: "temp-category",
    name: "active",
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    autoLockAt: null,
    locked: false,
    invitedUserIds: [],
  };
  const store = setupTempStore([expired, active]);
  const manager = new TempVoiceChannelManager();
  const guild = new FakeGuild() as any;
  const expiredChannel = guild.addChannel(
    new FakeVoiceChannel("expired-vc", "expired")
  );
  expiredChannel.parentId = "temp-category";
  const activeChannel = guild.addChannel(
    new FakeVoiceChannel("active-vc", "active")
  );
  activeChannel.parentId = "temp-category";
  const client = {
    guilds: {
      cache: { get: (id: string) => (id === guild.id ? guild : undefined) },
      fetch: async () => guild,
    },
  } as any;

  try {
    await manager.recoverActiveChannels(client);
    assert(expiredChannel.deleted, "expired channel should be deleted");
    assert(
      !store.records.has("expired-vc"),
      "expired record should be deleted"
    );
    assert(
      manager.getScheduledExpiryDelay("active-vc")! > 0,
      "active record should be rescheduled"
    );
  } finally {
    store.restore();
  }
});

const OWNER = "111111111111111111";
const INVITEE = "222222222222222222";

function controlId(payload: any, action: string): string {
  const component = payload.components
    .flatMap((row: any) => row.toJSON().components)
    .find((component: any) =>
      component.custom_id?.startsWith("ux:vc:" + action + ":")
    );
  assert(component, "Expected action " + action);
  return component.custom_id;
}

test("VC panel creates, invites, locks, changes limit and removes access through dispatcher", async () => {
  configureChannels();
  const store = setupTempStore();
  const guild = new FakeGuild() as any;
  guild.addMember(new FakeGuildMember(OWNER));
  const invitee = guild.addMember(new FakeGuildMember(INVITEE));
  const handler = new CommandHandler();
  handler.loadCommands();
  const command = handler.vcCommand;
  const opts = { guild, channelId: "bot-commands" };
  try {
    const open = interaction(OWNER, { subcommand: "manage", guild });
    await handler.handleInteraction(open);
    let payload = open.replies[0].payload;
    const createButton = createControlInteraction(
      "button",
      controlId(payload, "private"),
      OWNER,
      opts
    );
    await handler.handleInteraction(createButton);
    const modal = createButton.replies[0].payload.toJSON();
    assertEqual(
      modal.components.length,
      3,
      "Creation editor has name, limit and auto-lock"
    );
    const createModal = createControlInteraction(
      "modal",
      modal.custom_id,
      OWNER,
      { ...opts, fields: { name: "Squad Room", limit: "6", "auto-lock": "20" } }
    );
    await handler.handleInteraction(createModal);
    payload = createModal.replies[0].payload;
    const record = Array.from(store.records.values())[0];
    assertEqual(record.name, "squad-room", "Shared name normalisation");
    assert(
      record.locked && record.autoLockAt,
      "Private with optional auto-lock persisted"
    );
    assertEqual(
      payload.components.length,
      3,
      "Panel includes actions and native selectors"
    );
    const foreign = createControlInteraction(
      "user-select",
      controlId(payload, "invite"),
      INVITEE,
      { ...opts, values: [OWNER] }
    );
    await handler.handleInteraction(foreign);
    assert(
      /no longer available/i.test(foreign.replies[0].payload.content),
      "Foreign session rejected"
    );
    const invite = createControlInteraction(
      "user-select",
      controlId(payload, "invite"),
      OWNER,
      { ...opts, values: [INVITEE] }
    );
    await handler.handleInteraction(invite);
    payload = invite.replies[0].payload;
    assert(
      store.records.get(record.channelId)?.invitedUserIds.includes(INVITEE),
      "Invite uses native selector"
    );
    const unlock = createControlInteraction(
      "button",
      controlId(payload, "unlock"),
      OWNER,
      opts
    );
    await handler.handleInteraction(unlock);
    payload = unlock.replies[0].payload;
    assertEqual(store.records.get(record.channelId)?.locked, false, "Unlocked");
    const limit = createControlInteraction(
      "button",
      controlId(payload, "limit"),
      OWNER,
      opts
    );
    await handler.handleInteraction(limit);
    const limitModal = createControlInteraction(
      "modal",
      limit.replies[0].payload.toJSON().custom_id,
      OWNER,
      { ...opts, fields: { limit: "9" } }
    );
    await handler.handleInteraction(limitModal);
    payload = limitModal.replies[0].payload;
    assertEqual(
      guild.channels.cache.get(record.channelId).userLimit,
      9,
      "Limit changed via modal"
    );
    // Call the feature directly here to avoid unrelated generic command-spam limits
    // from compressing an entire multi-step human workflow into one millisecond.
    invitee.voice.channelId = record.channelId;
    const remove = createControlInteraction(
      "user-select",
      controlId(payload, "remove"),
      OWNER,
      { ...opts, values: [INVITEE] }
    );
    await command.handleUserSelectMenu(remove);
    payload = remove.replies[0].payload;
    assertEqual(
      invitee.voice.channelId,
      null,
      "Removed user actually disconnected"
    );
    const deleteButton = createControlInteraction(
      "button",
      controlId(payload, "delete"),
      OWNER,
      opts
    );
    await command.handleButtonPress(deleteButton);
    const confirm = createControlInteraction(
      "button",
      controlId(deleteButton.replies[0].payload, "confirm-delete"),
      OWNER,
      opts
    );
    await command.handleButtonPress(confirm);
    assertEqual(
      store.records.size,
      0,
      "Confirmed deletion clears durable record"
    );
    const replay = createControlInteraction(
      "button",
      confirm.customId,
      OWNER,
      opts
    );
    await command.handleButtonPress(replay);
    assert(
      /no longer available/i.test(replay.replies[0].payload.content),
      "Single-use confirmation"
    );
  } finally {
    store.restore();
  }
});

test("VC manager serialises concurrent invite/remove and reports unverified disconnect", async () => {
  configureChannels();
  const store = setupTempStore();
  const guild = new FakeGuild() as any;
  const other = "333333333333333333";
  const member = guild.addMember(new FakeGuildMember(INVITEE));
  guild.addMember(new FakeGuildMember(other));
  const manager = new TempVoiceChannelManager();
  try {
    const created = await manager.create({
      guild,
      ownerId: OWNER,
      name: "room",
    });
    assert(created.ok, "Created");
    if (!created.ok) return;
    const stale = created.record;
    await Promise.all([
      manager.addUsers(stale, guild, [INVITEE]),
      manager.addUsers(stale, guild, [other]),
    ]);
    assertEqual(
      store.records.get(stale.channelId)?.invitedUserIds.length,
      2,
      "No lost concurrent invitation"
    );
    member.voice.channelId = stale.channelId;
    member.voice.setChannel = async () => {
      throw new Error("Denied");
    };
    const [removed] = await Promise.all([
      manager.removeUsers(stale, guild, [INVITEE]),
      manager.addUsers(stale, guild, [other]),
    ]);
    assertEqual(
      removed.disconnected.length,
      0,
      "Failed disconnect never reported as successful"
    );
    assertEqual(
      removed.disconnectUnverified[0],
      INVITEE,
      "Unverified disconnect identified"
    );
    assertEqual(
      store.records.get(stale.channelId)?.invitedUserIds.join(","),
      other,
      "Fresh lists preserve other invite"
    );
    const wrong = await manager.addUsers(stale, guild, ["444444444444444444"]);
    assertEqual(
      wrong.failed.length,
      1,
      "Unknown guild member is not given access"
    );
  } finally {
    store.restore();
  }
});

test("VC delete confirmation cannot delete a replacement room and expiry cleanup is idempotent", async () => {
  configureChannels();
  const store = setupTempStore();
  const guild = new FakeGuild() as any;
  const cmd = new VcCommand();
  const opts = { guild, channelId: "bot-commands" };
  try {
    const created = await cmd.manager.create({
      guild,
      ownerId: OWNER,
      name: "original",
    });
    if (!created.ok) throw new Error("Create failed");
    const open = interaction(OWNER, { subcommand: "manage", guild });
    await cmd.execute(open);
    const deleteButton = createControlInteraction(
      "button",
      controlId(open.replies[0].payload, "delete"),
      OWNER,
      opts
    );
    await cmd.handleButtonPress(deleteButton);
    const confirmId = controlId(
      deleteButton.replies[0].payload,
      "confirm-delete"
    );
    await Promise.all([
      cmd.manager.deleteExact(created.record, guild),
      cmd.manager.deleteExact(created.record, guild),
    ]);
    const replacement = await cmd.manager.create({
      guild,
      ownerId: OWNER,
      name: "replacement",
    });
    if (!replacement.ok) throw new Error("Replacement failed");
    const stale = createControlInteraction("button", confirmId, OWNER, opts);
    await cmd.handleButtonPress(stale);
    assert(
      store.records.has(replacement.record.channelId),
      "Old confirmation does not delete replacement"
    );
    assert(
      !guild.channels.cache.get(replacement.record.channelId).deleted,
      "Replacement Discord channel untouched"
    );
  } finally {
    store.restore();
  }
});

test("VC expiry revalidates timer generation, current deadline and Discord failure before deletion", async () => {
  configureChannels();
  const store = setupTempStore();
  const guild = new FakeGuild() as any;
  const manager = new TempVoiceChannelManager();
  const originalTimeout = global.setTimeout;
  const originalClear = global.clearTimeout;
  const originalNow = Date.now;
  let now = originalNow();
  const timers: Array<{ fire: () => void; unref: () => void }> = [];
  global.setTimeout = ((fire: () => void) => {
    const timer = { fire, unref: () => {} };
    timers.push(timer);
    return timer;
  }) as unknown as typeof setTimeout;
  global.clearTimeout = (() => {}) as typeof clearTimeout;
  Date.now = () => now;
  const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    const created = await manager.create({
      guild,
      ownerId: OWNER,
      name: "expiry",
      now: new Date(now),
    });
    if (!created.ok) throw new Error("Creation failed");
    const id = created.record.channelId;
    const initialTimer = timers.at(-1)!;
    initialTimer.fire();
    await drain();
    assert(store.records.has(id), "Early expiry cannot delete active room");
    const currentTimer = timers.at(-1)!;
    assert(currentTimer !== initialTimer, "Early callback rescheduled");
    now = created.record.expiresAt.getTime();
    initialTimer.fire();
    await drain();
    assert(store.records.has(id), "Superseded timer cannot delete room");
    const fetch = guild.channels.fetch;
    guild.channels.fetch = async () => {
      throw Object.assign(new Error("Forbidden"), { code: 50013 });
    };
    currentTimer.fire();
    await drain();
    assert(store.records.has(id), "Unverified Discord resource retained");
    const retry = timers.at(-1)!;
    assert(retry !== currentTimer, "Uncertain deletion retries");
    guild.channels.fetch = fetch;
    retry.fire();
    await drain();
    assert(!store.records.has(id), "Verified expiry deletes record");
    assert(
      !(await guild.channels.fetch(id)),
      "Verified expiry deletes Discord room"
    );
    const next = await manager.create({
      guild,
      ownerId: OWNER,
      name: "replacement",
      now: new Date(now),
    });
    if (!next.ok) throw new Error("Replacement failed");
    retry.fire();
    await drain();
    assert(
      store.records.has(next.record.channelId),
      "Old callback cannot remove replacement room"
    );
  } finally {
    global.setTimeout = originalTimeout;
    global.clearTimeout = originalClear;
    Date.now = originalNow;
    store.restore();
  }
});

test("VC creation with an uncertain database acknowledgement never creates another room on retry", async () => {
  configureChannels();
  const store = setupTempStore();
  const guild = new FakeGuild() as any;
  const manager = new TempVoiceChannelManager();
  const delegate = (prismaClient as any).temporaryVoiceChannel;
  const create = delegate.create;
  const options = { guild, ownerId: OWNER, name: "room" };
  try {
    delegate.create = async () => {
      throw new Error("write unverified");
    };
    const first = await manager.create(options);
    assert(
      !first.ok && first.reason === "creation_unverified",
      "Creation is reported as uncertain"
    );
    const originalRoom = await guild.channels.fetch("vc-1");
    assert(!!originalRoom, "Unverified channel preserved");
    delegate.create = create;
    const retry = await manager.create(options);
    assert(
      !retry.ok && retry.reason === "creation_unverified",
      "Retry blocked until absence or record verified"
    );
    assert(!(await guild.channels.fetch("vc-2")), "No duplicate Discord room");
    await originalRoom.delete();
    const recreated = await manager.create(options);
    assert(recreated.ok, "Confirmed channel deletion releases owner guard");
  } finally {
    store.restore();
  }
});

test("VC unknown Discord resource retains record; organiser override remains limited to slash info/delete", async () => {
  configureChannels();
  const store = setupTempStore();
  const guild = new FakeGuild() as any;
  const cmd = new VcCommand();
  const organiser = guild.addMember(
    new FakeGuildMember(INVITEE, ["organiser"])
  );
  try {
    const created = await cmd.manager.create({
      guild,
      ownerId: OWNER,
      name: "room",
    });
    if (!created.ok) throw new Error("Create failed");
    const foreign = interaction(INVITEE, {
      guild,
      subcommand: "delete",
      users: {
        user: {
          id: OWNER,
          toString: () => `<@${OWNER}>` as const,
          valueOf: () => OWNER,
        },
      },
    });
    await cmd.execute(foreign);
    assert(
      store.records.has(created.record.channelId),
      "Non-organiser cannot delete another user's room"
    );
    const originalFetch = guild.channels.fetch;
    guild.channels.fetch = async () => {
      throw Object.assign(new Error("Forbidden"), { code: 50013 });
    };
    const open = interaction(OWNER, { subcommand: "manage", guild });
    await cmd.execute(open);
    const payload = open.replies[0].payload;
    assert(
      payload.embeds[0]
        .toJSON()
        .fields.some(
          (field: any) =>
            field.name === "Resource" && /unverified/i.test(field.value)
        ),
      "Resource unavailable indicated"
    );
    let failed = false;
    try {
      await cmd.manager.deleteExact(created.record, guild);
    } catch {
      failed = true;
    }
    assert(
      failed && store.records.has(created.record.channelId),
      "Unknown resource is not deleted from database"
    );
    guild.channels.fetch = originalFetch;
    const admin = interaction(INVITEE, {
      guild,
      subcommand: "delete",
      member: organiser,
      users: {
        user: {
          id: OWNER,
          toString: () => `<@${OWNER}>` as const,
          valueOf: () => OWNER,
        },
      },
    });
    await cmd.execute(admin);
    assertEqual(
      store.records.size,
      0,
      "Organiser retains explicit slash delete override"
    );
  } finally {
    store.restore();
  }
});
