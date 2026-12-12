import { createHash, randomUUID } from "crypto";
import {
  EmbedBuilder,
  Guild,
  PermissionFlagsBits as P,
  REST,
  Routes,
  TextChannel,
} from "discord.js";
import type { EventGame, EventGameDelivery } from "@prisma/client";
import { ConfigManager } from "../ConfigManager";
import { attachDiscordRateLimitLogging } from "../util/DiscordRateLimitLog";
import {
  eventTeamOverwrites,
  loadGuildResources,
  sameOverwrites,
  reservedResource,
  parseCheckpoint,
  definitiveCreateFailure,
} from "./EventTeamDiscordResources";
import {
  ownedIds,
  validChannel,
  validRole,
  validOrganiser,
} from "./EventTeamDiscordPreflight";
import {
  eventGameService,
  audit,
  activeGameStatuses,
} from "./EventGameService";
import { EventRequestError } from "./EventRequestError";
import { matchFormat } from "./EventGameRules";
import { escapeText } from "../util/Utils";
import { prismaClient } from "../database/prismaClient";

export const CHECK = "✅";
const marker = (g: EventGame, d: EventGameDelivery) =>
  "EVENT_GAME:v1:" + g.id + ":" + d.teamId;
const sideName = (s: EventGame["sides"][number]) =>
  s.label + (s.colour ? " (" + s.colour + ")" : "");
export function gameAnnouncement(g: EventGame, d: EventGameDelivery) {
  const own = g.sides.find((s) => s.teams.some((t) => t.teamId === d.teamId));
  const lines = g.sides.map((s) => {
    const line =
      sideName(s) + ": " + s.teams.map((t) => escapeText(t.name)).join(" + ");
    return s.id === own?.id ? "**" + line + " — YOUR SIDE**" : line;
  });
  const allies =
    own?.teams
      .filter((t) => t.teamId !== d.teamId)
      .map((t) => escapeText(t.name))
      .join(", ") || "None";
  const opponents = g.sides
    .filter((s) => own && s.id !== own.id)
    .flatMap((s) => s.teams.map((t) => escapeText(t.name)))
    .join(", ");
  const details = [
    "**Time:** <t:" +
      Math.floor(g.scheduledAt.getTime() / 1000) +
      ":F> (<t:" +
      Math.floor(g.scheduledAt.getTime() / 1000) +
      ":R>)",
    "**Map:** " + escapeText(g.map),
    "**Settings:** " + escapeText(g.settings || "None specified"),
    "**Format:** " + matchFormat(g.sides),
    ...(g.playersNeeded != null
      ? ["Team readiness target: " + g.playersNeeded]
      : []),
    ...(g.sidePlayersNeeded != null
      ? ["Side readiness target: " + g.sidePlayersNeeded]
      : []),
    g.availabilityStatus === "OPEN"
      ? "React with " +
        CHECK +
        " to register for this game. Remove your reaction if you can no longer play. Registration is not attendance."
      : "Availability: " +
        g.availabilityStatus +
        ". Reactions no longer update the recorded availability.",
    "Match status: " + g.status,
  ];
  const embed = new EmbedBuilder()
    .setTitle(g.type + " • Game #" + g.number + (g.title ? " — " + escapeText(g.title) : ""))
    .setFooter({ text: marker(g, d) });
  const description = [
    ...details,
    ...(!g.sides.length
      ? ["**Teams:** To be decided after availability is checked."]
      : own
        ? [...lines, "**Allies:** " + allies, "**Opponents:** " + opponents]
        : ["**Your team is not currently selected to play.**", ...lines]),
  ].join("\n");
  if (description.length <= 4096) return embed.setDescription(description);
  embed.setDescription(
    [
      ...details,
      own
        ? "Your team is on " + sideName(own) + ". All other teams on your side are allies; the remaining sides are opponents."
        : g.sides.length ? "Your team is not currently selected to play." : "Teams to be decided.",
    ].join("\n")
  );
  for (const s of g.sides) {
    const heading =
      sideName(s) +
      (s.id === own?.id ? " — YOUR SIDE / ALLIES" : own ? " — OPPONENTS" : "");
    let field = "";
    for (const t of s.teams) {
      const name = escapeText(t.name) + (t.teamId === d.teamId ? " (you)" : "");
      if (field && field.length + name.length + 1 > 1024) {
        embed.addFields({ name: heading, value: field });
        field = "";
      }
      field += (field ? "\n" : "") + name;
    }
    if (field) embed.addFields({ name: heading, value: field });
  }
  return embed;
}
async function validateChannels(
  guild: Guild,
  g: EventGame,
  deliveries: EventGameDelivery[]
) {
  const [ctx, teams] = await Promise.all([
    loadGuildResources(guild),
    prismaClient.eventTeam.findMany({
      where: { event: { guildId: guild.id } },
      include: {
        event: {
          select: {
            id: true,
            guildId: true,
            state: true,
            teamsConfirmedAt: true,
            draft: { select: { status: true } },
          },
        },
      },
    }),
  ]);
  const owned = ownedIds(teams);
  const result = new Map<string, TextChannel>();
  for (const d of deliveries) {
    const team = teams.find(
      (t) => t.id === d.teamId && t.eventId === g.eventId && !t.deletedAt
    );
    const channel = ctx.channels.get(d.channelId),
      role = ctx.roles.get(d.roleId);
    if (
      !team ||
      team.discordRoleId !== d.roleId ||
      team.discordTextChannelId !== d.channelId ||
      parseCheckpoint(team.resourceOperation).pending ||
      !channel ||
      !role ||
      !validOrganiser(ctx, owned) ||
      !validRole(ctx, team, role, owned) ||
      !validChannel(ctx, "text", channel, owned) ||
      channel.parentId !== ctx.category?.id ||
      !sameOverwrites(
        channel,
        eventTeamOverwrites(
          guild.id,
          role.id,
          ConfigManager.getConfig().roles.organiserRole,
          ctx.bot.id,
          "text"
        )
      ) ||
      !channel
        .permissionsFor(ctx.bot)
        ?.has(
          P.ViewChannel |
            P.SendMessages |
            P.ReadMessageHistory |
            P.EmbedLinks |
            P.AddReactions
        ) ||
      (!role.mentionable &&
        !channel.permissionsFor(ctx.bot)?.has(P.MentionEveryone))
    )
      throw new EventRequestError(
        "Team channel/role is missing, unsafe or lacks announcement permissions. Sync teams and check bot permissions before publishing."
      );
    result.set(d.teamId, channel as TextChannel);
  }
  return result;
}
const restByClient = new WeakMap<Guild["client"], REST>();
async function post(guild: Guild, g: EventGame, d: EventGameDelivery) {
  let rest = restByClient.get(guild.client);
  if (!rest) {
    if (!guild.client.token) throw new Error("Bot is not authenticated.");
    rest = new REST({ retries: 0 }).setToken(guild.client.token);
    attachDiscordRateLimitLogging(rest);
    restByClient.set(guild.client, rest);
  }
  const response = (await rest.post(Routes.channelMessages(d.channelId), {
    body: {
      content: "<@&" + d.roleId + ">",
      embeds: [gameAnnouncement(g, d).toJSON()],
      nonce: createHash("sha256")
        .update(g.id + "|" + d.teamId)
        .digest("hex")
        .slice(0, 24),
      enforce_nonce: true,
      allowed_mentions: { parse: [], roles: [d.roleId] },
    },
  })) as { id?: string };
  if (!response.id) throw new Error("Missing message ID.");
  return response.id;
}
async function checkpoint(
  guildId: string,
  g: EventGame,
  teamId: string,
  expected: EventGameDelivery["status"],
  patch: Partial<EventGameDelivery>,
  attempt?: string | null
) {
  return eventGameService.mutate(
    guildId,
    g.eventId,
    g.number,
    async (tx, current) => {
      const d = current.deliveries.find((d) => d.teamId === teamId);
      if (
        !d ||
        d.status !== expected ||
        (attempt !== undefined && d.attemptId !== attempt)
      )
        return null;
      if (
        expected === "PENDING" &&
        (!activeGameStatuses.includes(current.status) ||
          current.availabilityStatus !== "OPEN")
      )
        throw new EventRequestError(
          "Game is no longer open for announcement delivery."
        );
      const deliveries = current.deliveries.map((row) =>
        row.teamId === teamId ? { ...row, ...patch } : row
      );
      return tx.eventGame.update({
        where: { id: current.id },
        data: { deliveries, revision: { increment: 1 } },
      });
    }
  );
}
export interface EventGameDeliveryIO {
  validate: typeof validateChannels;
  send: typeof post;
}
const discordDelivery: EventGameDeliveryIO = {
  validate: validateChannels,
  send: post,
};
const activeAttempts = new Set<string>();
export async function publishEventGame(
  guild: Guild,
  g: EventGame,
  io = discordDelivery,
  onlyTeamId?: string
) {
  if (!activeGameStatuses.includes(g.status) || g.availabilityStatus !== "OPEN")
    throw new EventRequestError(
      "Only open scheduled/in-progress games can be published."
    );
  // Validate every selected destination before sending any announcement.
  const candidates = g.deliveries.filter(
    (d) =>
      (d.status === "PENDING" || d.status === "SENT") &&
      (!onlyTeamId || d.teamId === onlyTeamId)
  );
  for (const d of candidates) {
    const embed = gameAnnouncement(g, d);
    if (embed.length > 6000)
      throw new EventRequestError("Announcement exceeds Discord embed limits.");
    embed.toJSON();
  }
  const channels = candidates.length
    ? await io.validate(guild, g, candidates)
    : new Map<string, TextChannel>();
  for (const original of candidates) {
    let d = original;
    if (d.status === "PENDING") {
      const attempt = randomUUID();
      const claimed = await checkpoint(guild.id, g, d.teamId, "PENDING", {
        status: "SENDING",
        attemptId: attempt,
        attemptedAt: new Date(),
      });
      if (!claimed) continue;
      d = claimed.deliveries.find((row) => row.teamId === d.teamId)!;
      activeAttempts.add(attempt);
      try {
        const messageId = await io.send(guild, claimed, d);
        const saved = await checkpoint(
          guild.id,
          g,
          d.teamId,
          "SENDING",
          { status: "SENT", messageId },
          attempt
        );
        if (!saved) continue;
        d = saved.deliveries.find((row) => row.teamId === d.teamId)!;
      } catch (error) {
        // Only a definitive rejection can safely return to PENDING. A network
        // or database checkpoint error leaves SENDING for explicit recovery.
        if (definitiveCreateFailure(error))
          await checkpoint(
            guild.id,
            g,
            d.teamId,
            "SENDING",
            { status: "PENDING", attemptId: null, attemptedAt: null },
            attempt
          );
        console.warn(
          "[events] Game announcement delivery needs attention",
          g.id,
          d.teamId
        );
        continue;
      } finally {
        activeAttempts.delete(attempt);
      }
    }
    if (d.status === "SENT" && d.messageId) {
      try {
        const message = await channels
          .get(d.teamId)!
          .messages.fetch(d.messageId);
        if (
          message.author.id !== guild.client.user?.id ||
          !message.embeds.some((e) => e.footer?.text === marker(g, d))
        )
          continue;
        await message.react(CHECK);
        await checkpoint(
          guild.id,
          g,
          d.teamId,
          "SENT",
          { status: "READY" },
          d.attemptId
        );
      } catch {
        /* retry reaction separately */
      }
    }
  }
  return eventGameService.get(guild.id, g.eventId, g.number);
}
export async function recoverEventGameDelivery(
  guild: Guild,
  g: EventGame,
  teamId: string,
  messageId: string,
  actor: string,
  io = discordDelivery
) {
  const d = g.deliveries.find((d) => d.teamId === teamId);
  if (!d || d.status !== "SENDING")
    throw new EventRequestError("Select a team with uncertain delivery.");
  const channels = await io.validate(guild, g, [d]);
  const message = await channels.get(teamId)!.messages.fetch(messageId);
  if (
    message.author.id !== guild.client.user?.id ||
    !message.embeds.some((e) => e.footer?.text === marker(g, d))
  )
    throw new EventRequestError(
      "Message is not the exact bot announcement for this game/team."
    );
  await eventGameService.mutate(
    guild.id,
    g.eventId,
    g.number,
    async (tx, current) => {
      const row = current.deliveries.find((r) => r.teamId === teamId);
      if (row?.status !== "SENDING" || row.attemptId !== d.attemptId)
        throw new EventRequestError("Delivery changed; inspect again.");
      return tx.eventGame.update({
        where: { id: g.id },
        data: {
          deliveries: current.deliveries.map((r) =>
            r.teamId === teamId ? { ...r, status: "SENT", messageId } : r
          ),
          revision: { increment: 1 },
          audit: {
            push: audit("RECOVER_DELIVERY", actor, null, d, {
              teamId,
              messageId,
            }),
          },
        },
      });
    }
  );
  return publishEventGame(
    guild,
    await eventGameService.get(guild.id, g.eventId, g.number),
    io,
    teamId
  );
}
// If the exact POST outcome cannot be recovered, the organiser must inspect
// the channel and explicitly choose retry or skip. Never automatically repeat.
export async function resolveUncertainDelivery(
  guild: Guild,
  g: EventGame,
  teamId: string,
  attempt: string,
  decision: "retry" | "skip",
  actor: string,
  reason: string
) {
  if (!reason.trim() || !["retry", "skip"].includes(decision))
    throw new EventRequestError("Provide a decision and investigation reason.");
  const updated = await eventGameService.mutate(
    guild.id,
    g.eventId,
    g.number,
    async (tx, current) => {
      const row = current.deliveries.find((r) => r.teamId === teamId);
      if (row?.status !== "SENDING" || row.attemptId !== attempt)
        throw new EventRequestError(
          "Uncertain delivery token does not match; view the game."
        );
      if (
        activeAttempts.has(attempt) ||
        !row.attemptedAt ||
        Date.now() - row.attemptedAt.getTime() < 120000
      )
        throw new EventRequestError(
          "An announcement request may still be running. Investigate its outcome before resolving it (minimum two minutes from attempt)."
        );
      if (
        decision === "retry" &&
        (!activeGameStatuses.includes(current.status) ||
          current.availabilityStatus !== "OPEN")
      )
        throw new EventRequestError(
          "Only open scheduled/in-progress games can retry a send."
        );
      const next = {
        ...row,
        status:
          decision === "retry" ? ("PENDING" as const) : ("SKIPPED" as const),
        attemptId: null,
        attemptedAt: null,
      };
      return tx.eventGame.update({
        where: { id: g.id },
        data: {
          deliveries: current.deliveries.map((r) =>
            r.teamId === teamId ? next : r
          ),
          revision: { increment: 1 },
          audit: { push: audit("RESOLVE_DELIVERY", actor, reason, row, next) },
        },
      });
    }
  );
  return updated;
}

// Database state remains authoritative if Discord no longer permits editing.
export async function refreshEventGameMessages(guild: Guild, g: EventGame) {
  const failures: string[] = [];
  for (const d of g.deliveries) {
    if (!d.messageId || !["READY", "SENT"].includes(d.status)) continue;
    try {
      const channel = await guild.channels.fetch(d.channelId);
      if (
        !channel ||
        !channel.isTextBased() ||
        channel.isThread() ||
        reservedResource(d.channelId)
      )
        throw new Error("Channel unavailable");
      const message = await channel.messages.fetch({
        message: d.messageId,
        force: true,
      });
      if (
        message.author.id !== guild.client.user?.id ||
        !message.embeds.some((e) => e.footer?.text === marker(g, d))
      )
        throw new Error("Unexpected announcement");
      const current = await eventGameService.get(guild.id, g.eventId, g.number);
      await message.edit({
        embeds: [gameAnnouncement(current, d)],
        allowedMentions: { parse: [], roles: [] },
      });
    } catch {
      failures.push(d.teamId);
    }
  }
  return failures;
}
export async function reactionUsers(
  guild: Guild,
  g: EventGame,
  d: EventGameDelivery
): Promise<Set<string> | null> {
  if (d.status !== "READY" || !d.messageId || reservedResource(d.channelId))
    return null;
  try {
    const channel = await guild.channels.fetch(d.channelId);
    if (!channel || !channel.isTextBased() || channel.isThread()) return null;
    const message = await channel.messages.fetch({
      message: d.messageId,
      force: true,
    });
    if (
      message.author.id !== guild.client.user?.id ||
      !message.embeds.some((e) => e.footer?.text === marker(g, d))
    )
      return null;
    const reaction = message.reactions.cache.find(
      (r) => r.emoji.name === CHECK && !r.emoji.id
    );
    if (!reaction) return new Set();
    const users = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < 100; page++) {
      const batch = await reaction.users.fetch({ limit: 100, after });
      for (const user of batch.values()) if (!user.bot) users.add(user.id);
      if (batch.size < 100) return users;
      const last = batch.last()?.id;
      if (!last || last === after) return null;
      after = last;
    }
    return null;
  } catch {
    return null;
  }
}
