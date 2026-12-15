import {
  ApplicationCommandOptionType,
  ChannelType,
  Collection,
  MessageFlags,
} from "discord.js";
import { ConfigManager } from "../../src/ConfigManager";
import { CommandHandler } from "../../src/commands/CommandHandler";
import { createEventDiscordFixture } from "./eventTeamDiscordFixture";
import {
  type EventDraftService,
  withdrawFromEventDraftLocked,
} from "../../src/logic/EventDraftService";
import { lockEvent } from "../../src/logic/EventTransaction";

/** Production command and message adapters, with Discord I/O replaced at the boundary. */
export function createEventDraftDiscordFixture(guildId: string) {
  const f = createEventDiscordFixture(guildId);
  const channel = f.addChannel(
    guildId + "-picking",
    ChannelType.GuildText,
    null
  );
  channel.guildId = guildId;
  f.guild.members.me = f.bot;
  f.client.user = { id: f.bot.id };
  f.client.channels = {
    fetch: async (id: string) => f.channelMap.get(id) ?? null,
  };
  const messages = new Collection<string, any>();
  const payloads: any[] = [];
  const replies: any[] = [];
  let serial = 0;
  let sendAfter: (() => Promise<void>) | undefined;
  let beforeFetch: (() => Promise<void>) | undefined;
  function apply(m: any, payload: any) {
    const content = payload.content ?? "";
    const rows = (payload.components ?? []).map((row: any) => row.toJSON());
    if (
      content.length > 2000 ||
      rows.length > 5 ||
      rows.some(
        (r: any) =>
          r.components.length > 5 ||
          r.components.some(
            (c: any) => c.custom_id.length > 100 || c.label.length > 80
          )
      )
    )
      throw new Error("Discord payload limit exceeded");
    if (payload.allowedMentions?.parse?.length !== 0)
      throw new Error("Unsafe public mentions");
    const embeds = (payload.embeds ?? []).map((e: any) => e.toJSON());
    if (
      embeds.some(
        (e: any) =>
          (e.description?.length ?? 0) > 4096 || (e.title?.length ?? 0) > 256
      )
    )
      throw new Error("Discord embed limit exceeded");
    payloads.push({ content, components: rows, embeds });
    m.content = content;
    m.embeds = embeds.map((e: any) => ({ ...e, toJSON: () => e }));
    m.components = rows.map((row: any) => ({
      toJSON: () => row,
      components: row.components.map((c: any) => ({
        ...c,
        customId: c.custom_id,
        toJSON: () => c,
      })),
    }));
    return m;
  }
  channel.messages = {
    fetch: async (query: any) => {
      await beforeFetch?.();
      const id = typeof query === "string" ? query : query.message;
      if (id) {
        const m = messages.get(id);
        if (!m)
          throw Object.assign(new Error("Unknown message"), { code: 10008 });
        return m;
      }
      return new Collection([...messages].reverse().slice(0, query.limit));
    },
  };
  channel.send = async (payload: any) => {
    const m: any = {
      id: String(++serial),
      author: { id: f.bot.id },
      edit: async (next: any) => apply(m, next),
    };
    apply(m, payload);
    messages.set(m.id, m);
    await sendAfter?.();
    return m;
  };
  const organiser = f.addMember("organiser", [
    ConfigManager.getConfig().roles.organiserRole,
  ]);
  const interaction = (userId = organiser.id, kind = "slash") => {
    const calls: { method: string; payload: any }[] = [];
    const i: any = {
      guildId,
      guild: f.guild,
      client: f.client,
      channelId: channel.id,
      channel,
      member: f.memberMap.get(userId),
      user: { id: userId, tag: userId },
      commandName: "event",
      deferred: false,
      replied: false,
      calls,
      isChatInputCommand: () => kind === "slash",
      isButton: () => kind === "button",
      isAutocomplete: () => kind === "autocomplete",
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => false,
      isUserContextMenuCommand: () => false,
      isRepliable: () => kind !== "autocomplete",
      inGuild: () => true,
      deferReply: async (payload: any) => {
        i.deferred = true;
        calls.push({ method: "defer", payload });
      },
      editReply: async (payload: any) => {
        calls.push({ method: "edit", payload });
        if (i.failEdit) throw new Error("Synthetic response delivery failure");
      },
      deferUpdate: async () => {
        i.deferred = true;
        calls.push({ method: "deferUpdate", payload: {} });
      },
      update: async (payload: any) => {
        i.replied = true;
        calls.push({ method: "update", payload });
      },
      reply: async (payload: any) => {
        i.replied = true;
        calls.push({ method: "reply", payload });
      },
      followUp: async (payload: any) => {
        calls.push({ method: "follow", payload });
      },
      respond: async (payload: any) => {
        calls.push({ method: "respond", payload });
      },
    };
    return i;
  };
  const options = (
    group: string | null,
    action: string,
    values: Record<string, string | number | boolean> = {}
  ) => {
    const opts = Object.entries(values).map(([name, value]) => ({
      name,
      value,
      type:
        typeof value === "string"
          ? name === "player"
            ? ApplicationCommandOptionType.User
            : ApplicationCommandOptionType.String
          : typeof value === "number"
            ? ApplicationCommandOptionType.Integer
            : ApplicationCommandOptionType.Boolean,
    }));
    const sub = {
      name: action,
      type: ApplicationCommandOptionType.Subcommand,
      options: opts,
    };
    return {
      data: group
        ? [
            {
              name: group,
              type: ApplicationCommandOptionType.SubcommandGroup,
              options: [sub],
            },
          ]
        : [sub],
      getSubcommandGroup: () => group,
      getSubcommand: () => action,
      getString: (key: string) =>
        typeof values[key] === "string" ? values[key] : null,
      getUser: (key: string) =>
        typeof values[key] === "string" ? { id: values[key] } : null,
      getInteger: (key: string) =>
        typeof values[key] === "number" ? values[key] : null,
      getBoolean: (key: string) =>
        typeof values[key] === "boolean" ? values[key] : null,
    };
  };
  async function slash(
    handler: CommandHandler,
    group: string | null,
    action: string,
    values: Record<string, string | number | boolean> = {},
    userId?: string
  ) {
    const i = interaction(userId);
    i.options = options(group, action, values);
    await handler.handleInteraction(i);
    return i.calls as { method: string; payload: any }[];
  }
  async function autocomplete(
    handler: CommandHandler,
    action: string,
    focused: string,
    value: string,
    values: Record<string, string | number | boolean> = {},
    userId?: string
  ) {
    const i = interaction(userId, "autocomplete");
    i.options = {
      ...options("team", action, values),
      getFocused: () => ({ name: focused, value }),
    };
    await handler.handleInteraction(i);
    return i.calls as { method: string; payload: any }[];
  }
  async function click(
    handler: CommandHandler,
    customId: string,
    messageId: string,
    userId?: string,
    overrides: { channelId?: string; guildId?: string; failEdit?: boolean } = {}
  ) {
    const i = Object.assign(interaction(userId, "button"), overrides);
    i.customId = customId;
    i.message = messages.get(messageId) ?? { id: messageId };
    await handler.handleInteraction(i);
    return i.calls as { method: string; payload: any }[];
  }
  const message = (
    userId: string,
    content: string,
    extra: Record<string, unknown> = {}
  ) => ({
    guild: f.guild,
    channelId: channel.id,
    client: f.client,
    author: { id: userId, bot: false },
    system: false,
    content,
    reply: async (payload: any) => {
      replies.push(payload);
    },
    ...extra,
  });
  return Object.assign(f, {
    channel,
    messages,
    payloads,
    replies,
    organiser,
    slash,
    autocomplete,
    click,
    message,
    setSendAfter: (fn?: () => Promise<void>) => {
      sendAfter = fn;
    },
    setBeforeFetch: (fn?: () => Promise<void>) => {
      beforeFetch = fn;
    },
    publicResult: (calls: { method: string; payload: any }[]) =>
      calls.some(
        (c) =>
          c.method === "edit" &&
          !c.payload.content?.includes("operation failed") &&
          (Boolean(c.payload.content) ||
            (c.payload.embeds ?? []).some((embed: any) => {
              const data = embed.toJSON?.() ?? embed;
              return Boolean(data.title && data.description);
            }))
      ) &&
      !calls.some(
        (c) =>
          c.method === "defer" && c.payload?.flags === MessageFlags.Ephemeral
      ),
  });
}

// A serial, rollback-capable in-memory adapter exercises the actual domain
// service and foundation helpers. Real database races are tested separately.
export function createEventDraftPersistenceFixture(
  guildId = "guild",
  channelId = "channel"
) {
  const eventId = "event";
  let state: any = {
    event: {
      id: eventId,
      guildId,
      state: "OPEN",
      title: "Offline Cup",
      formRevision: 1,
      revision: 0,
      teamsConfirmedAt: null,
      questions: [],
    },
    owner: { guildId, currentEventId: eventId, revision: 0 },
    teams: ["a", "b"].map((id) => ({
      id,
      eventId,
      name: id,
      playingCapacity: null,
    })),
    roster: ["a", "b", "one", "two", "three"].map((id, i) => ({
      id,
      eventId,
      discordUserId: String(100 + i),
      minecraftUsername: id,
      minecraftUUID: (i + 1).toString(16).padStart(32, "0"),
      status: "CONFIRMED",
      answers: { private: "not projected" },
    })),
    memberships: [
      {
        id: "captain-a",
        eventId,
        signupId: "a",
        teamId: "a",
        kind: "PLAYING_CAPTAIN",
      },
      {
        id: "captain-b",
        eventId,
        signupId: "b",
        teamId: "b",
        kind: "NON_PLAYING_CAPTAIN",
      },
    ],
    draft: null,
    membershipCounter: 0,
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const matches = (row: any, where: any): boolean =>
    Object.entries(where ?? {}).every(([key, value]: [string, any]) => {
      if (key === "OR")
        return value.some((clause: any) => matches(row, clause));
      if (key === "NOT") return !matches(row, value);
      if (value && typeof value === "object") {
        if ("in" in value && !value.in.includes(row[key])) return false;
        if ("not" in value && row[key] === value.not) return false;
        if ("isSet" in value && (row[key] !== undefined) !== value.isSet)
          return false;
        if ("in" in value || "not" in value || "isSet" in value) return true;
        return !!row[key] && matches(row[key], value);
      }
      return row[key] === value;
    });
  const apply = (row: any, data: any) => {
    for (const [key, value] of Object.entries(data)) {
      row[key] =
        value && typeof value === "object" && "increment" in value
          ? row[key] + (value.increment as number)
          : copy(value);
    }
    return copy(row);
  };
  const select = (row: any, selection: any) =>
    selection
      ? Object.fromEntries(
          Object.keys(selection).map((key) => [key, copy(row[key])])
        )
      : copy(row);
  const updateMany = (rows: any[], where: any, data: any) => {
    const found = rows.filter((row) => matches(row, where));
    found.forEach((row) => apply(row, data));
    return { count: found.length };
  };
  const eventRow = () => ({ ...state.event, draft: state.draft });
  const teamRow = (team: any) => ({ ...team, event: eventRow() });
  const signupRow = (signup: any) => ({ ...signup, event: eventRow() });
  const membershipRow = (membership: any) => ({
    ...membership,
    event: eventRow(),
    team: state.teams.find((t: any) => t.id === membership.teamId),
    signup: state.roster.find((r: any) => r.id === membership.signupId),
  });
  const db: any = {
    $transaction: async (operation: any) => {
      const before = copy(state);
      try {
        return await operation(db);
      } catch (error) {
        state = before;
        throw error;
      }
    },
    standaloneEvent: {
      create: async ({ data }: any) =>
        copy(
          (state.event = {
            id: eventId,
            state: "DRAFT",
            revision: 0,
            formRevision: 1,
            teamsConfirmedAt: null,
            openedAt: null,
            createdAt: new Date(0),
            ...data,
          })
        ),
      findFirst: async ({ where }: any) =>
        state.event && matches(state.event, where) ? copy(eventRow()) : null,
      findUnique: async ({ where }: any) =>
        state.event && matches(state.event, where) ? copy(state.event) : null,
      findMany: async ({ where }: any) =>
        state.event && matches(state.event, where) ? [copy(state.event)] : [],
      updateMany: async ({ where, data }: any) =>
        updateMany([state.event], where, data),
      update: async ({ data }: any) => apply(state.event, data),
    },
    eventGuildState: {
      findUnique: async ({ where }: any) =>
        matches(state.owner, where) ? copy(state.owner) : null,
      updateMany: async ({ where, data }: any) =>
        updateMany([state.owner], where, data),
      upsert: async ({ update }: any) => apply(state.owner, update),
      update: async ({ data }: any) => apply(state.owner, data),
    },
    eventDraft: {
      findUnique: async ({ where }: any) =>
        state.draft && matches(state.draft, where) ? copy(state.draft) : null,
      upsert: async ({ create, update }: any) =>
        state.draft
          ? apply(state.draft, update)
          : copy((state.draft = { id: "draft", ...create })),
      update: async ({ data }: any) => apply(state.draft, data),
      updateMany: async ({ where, data }: any) =>
        updateMany(state.draft ? [state.draft] : [], where, data),
    },
    eventGame: { findMany: async () => [] },
    eventTeam: {
      count: async ({ where }: any) =>
        state.teams.filter((t: any) => matches(t, where)).length,
      findUnique: async ({ where }: any) =>
        copy(
          state.teams.find((t: any) => matches(t, where.eventId_nameKey)) ??
            null
        ),
      create: async ({ data }: any) => {
        const row = {
          id: data.nameKey,
          deletedAt: null,
          discordRoleId: null,
          discordTextChannelId: null,
          discordVoiceChannelId: null,
          resourceOperation: null,
          ...data,
        };
        state.teams.push(row);
        return copy(row);
      },
      findMany: async ({ where, select: selection, include }: any) =>
        state.teams
          .filter((t: any) => matches(teamRow(t), where))
          .map((t: any) => ({
            ...select(t, selection),
            ...(include?.event ? { event: copy(eventRow()) } : {}),
            ...(include?.memberships
              ? {
                  memberships: copy(
                    state.memberships.filter((m: any) => m.teamId === t.id)
                  ),
                }
              : {}),
          })),
      findFirst: async ({ where, include }: any) => {
        const team = state.teams.find((t: any) => matches(teamRow(t), where));
        return team ? copy(include?.event ? teamRow(team) : team) : null;
      },
      update: async ({ where, data }: any) =>
        apply(
          state.teams.find((t: any) => matches(t, where)),
          data
        ),
    },
    player: {
      findMany: async () =>
        state.roster.map((r: any) => ({
          discordSnowflake: r.discordUserId,
          primaryMinecraftAccount: r.minecraftUUID,
          latestIGN: r.currentName ?? r.minecraftUsername,
        })),
    },
    eventSignup: {
      findUnique: async ({ where }: any) => {
        const row = state.roster.find((r: any) =>
          matches(r, where.eventId_discordUserId)
        );
        return row ? copy(signupRow(row)) : null;
      },
      update: async ({ where, data }: any) =>
        apply(
          state.roster.find((r: any) => matches(r, where)),
          data
        ),
      findMany: async ({ where, select: selection }: any) =>
        state.roster
          .filter((r: any) => matches(signupRow(r), where))
          .map((r: any) => select(signupRow(r), selection)),
      findFirst: async ({ where }: any) =>
        copy(state.roster.find((r: any) => matches(r, where)) ?? null),
      count: async ({ where }: any) =>
        state.roster.filter((r: any) => matches(signupRow(r), where)).length,
      updateMany: async ({ where, data }: any) =>
        updateMany(state.roster, where, data),
    },
    eventTeamMembership: {
      findFirst: async ({ where, select: selection }: any) => {
        const row = state.memberships
          .map(membershipRow)
          .find((m: any) => matches(m, where));
        return row ? select(row, selection) : null;
      },
      update: async ({ where, data }: any) =>
        apply(
          state.memberships.find((m: any) => matches(m, where)),
          data
        ),
      updateMany: async ({ where, data }: any) =>
        updateMany(state.memberships, where, data),
      createMany: async ({ data }: any) => {
        for (const row of data)
          state.memberships.push({
            id: String(++state.membershipCounter),
            ...row,
          });
        return { count: data.length };
      },
      delete: async ({ where }: any) => {
        const index = state.memberships.findIndex((m: any) =>
          matches(m, where)
        );
        if (index < 0) throw new Error("Missing membership");
        return copy(state.memberships.splice(index, 1)[0]);
      },
      findMany: async ({ where, select: selection }: any) =>
        state.memberships
          .map(membershipRow)
          .filter((m: any) => matches(m, where))
          .map((m: any) => select(m, selection)),
      findUnique: async ({ where }: any) =>
        copy(
          state.memberships.find((m: any) =>
            matches(m, where.eventId_signupId)
          ) ?? null
        ),
      count: async ({ where }: any) =>
        state.memberships.filter((m: any) => matches(m, where)).length,
      create: async ({ data }: any) => {
        const row = { id: String(++state.membershipCounter), ...data };
        state.memberships.push(row);
        return copy(row);
      },
      deleteMany: async ({ where }: any) => {
        const count = state.memberships.filter((m: any) =>
          matches(m, where)
        ).length;
        state.memberships = state.memberships.filter(
          (m: any) => !matches(m, where)
        );
        return { count };
      },
    },
  };
  const start = (service: EventDraftService) =>
    service.startDraft(
      {
        guildId,
        eventId,
        channelId,
        format: "SNAKE",
        orderedTeamIds: ["b", "a"],
        selectedQuestionIds: [],
      },
      async () => guildId
    );
  const control = (draft: { runId: string; revision: number }) => ({
    guildId,
    eventId,
    runId: draft.runId,
    expectedRevision: draft.revision,
  });
  const pick = (
    service: EventDraftService,
    draft: { runId: string; revision: number },
    captainDiscordId: string,
    identifier: string
  ) =>
    service.pick({
      ...control(draft),
      channelId,
      captainDiscordId,
      identifier,
    });
  const withdraw = (signupId: string) =>
    db.$transaction(async (tx: any) => {
      const event = await lockEvent(tx, guildId, eventId);
      await withdrawFromEventDraftLocked(tx, event, signupId);
      state.roster.find((r: any) => r.id === signupId).status = "WITHDRAWN";
    });
  return { db, start, pick, control, withdraw, state: () => state };
}
