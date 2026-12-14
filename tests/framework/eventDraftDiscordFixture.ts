import {
  ApplicationCommandOptionType,
  ChannelType,
  Collection,
  MessageFlags,
} from "discord.js";
import { ConfigManager } from "../../src/ConfigManager";
import { CommandHandler } from "../../src/commands/CommandHandler";
import { createEventDiscordFixture } from "./eventTeamDiscordFixture";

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
          ? ApplicationCommandOptionType.String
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
    userId?: string
  ) {
    const i = interaction(userId, "button");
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
