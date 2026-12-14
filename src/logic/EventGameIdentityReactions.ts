import type { EventGame, EventGameDelivery } from "@prisma/client";
import type {
  Guild,
  MessageReaction,
  PartialMessageReaction,
  PartialUser,
  User,
} from "discord.js";
import { prismaClient } from "../database/prismaClient";
import { CHECK, matchesAnnouncement } from "./EventGameDiscord";
import {
  refreshLinkedIdentity,
  type RefreshOutcome,
} from "./EventIdentityRefresh";
import { rosterLocked, verifiedRosterTeam } from "./EventGameRosterState";
import { parseCheckpoint, reservedResource } from "./EventTeamDiscordResources";
import type { EventDatabase, EventTransaction } from "./EventTransaction";

export function acceptsIdentityReactions(game: EventGame) {
  return (
    game.status === "SCHEDULED" &&
    !game.actualStartAt &&
    !game.result &&
    !game.deliveries.some((d) => d.status === "SENDING") &&
    (game.availabilityStatus === "OPEN" || rosterLocked(game))
  );
}

function matchingDelivery(game: EventGame, delivery: EventGameDelivery) {
  const matching = game.deliveries.filter(
    (d) =>
      d.teamId === delivery.teamId &&
      d.status === "READY" &&
      !!d.messageId &&
      d.messageId === delivery.messageId &&
      d.channelId === delivery.channelId &&
      d.roleId === delivery.roleId
  );
  return matching.length === 1 ? matching[0] : null;
}

async function eligible(
  db: EventTransaction,
  game: EventGame,
  delivery: EventGameDelivery,
  guildId: string,
  userId: string
) {
  const [event, owner] = await Promise.all([
    db.standaloneEvent.findFirst({
      where: { id: game.eventId, guildId, state: { in: ["OPEN", "CLOSED"] } },
      select: { id: true },
    }),
    db.eventGuildState.findUnique({
      where: { guildId },
      select: { currentEventId: true },
    }),
  ]);
  if (
    !event ||
    owner?.currentEventId !== game.eventId ||
    !matchingDelivery(game, delivery) ||
    reservedResource(delivery.channelId) ||
    reservedResource(delivery.roleId) ||
    (rosterLocked(game) && !verifiedRosterTeam(game, delivery.teamId))
  )
    return false;
  const [signup, team] = await Promise.all([
    db.eventSignup.findUnique({
      where: {
        eventId_discordUserId: { eventId: game.eventId, discordUserId: userId },
      },
    }),
    db.eventTeam.findFirst({
      where: { id: delivery.teamId, eventId: game.eventId },
    }),
  ]);
  if (
    signup?.status !== "CONFIRMED" ||
    !team ||
    team.deletedAt ||
    team.discordTextChannelId !== delivery.channelId ||
    team.discordRoleId !== delivery.roleId ||
    parseCheckpoint(team.resourceOperation).pending
  )
    return false;
  const membership = await db.eventTeamMembership.findFirst({
    where: {
      eventId: game.eventId,
      signupId: signup.id,
      teamId: delivery.teamId,
      kind: { not: "NON_PLAYING_CAPTAIN" },
    },
    select: { id: true },
  });
  return !!membership;
}

/** Both gateway and reconciliation must supply the exact verified delivery.
 * Discord role evidence is refreshed outside the transaction; DB eligibility
 * is checked again inside the guarded identity persistence transaction. */
export async function refreshEventGameIdentity(
  game: EventGame,
  delivery: EventGameDelivery,
  guild: Guild,
  userId: string,
  db: EventDatabase = prismaClient
): Promise<RefreshOutcome> {
  const check = async (tx: EventTransaction) => {
    const current = await tx.eventGame.findUnique({ where: { id: game.id } });
    return (
      !!current &&
      current.eventId === game.eventId &&
      current.revision === game.revision &&
      acceptsIdentityReactions(current) &&
      !!matchingDelivery(current, delivery) &&
      eligible(tx, current, delivery, guild.id, userId)
    );
  };
  const hasRole = async () => {
    try {
      const member = await guild.members.fetch({ user: userId, force: true });
      return (
        member.id === userId &&
        !member.user.bot &&
        member.guild.id === guild.id &&
        member.roles.cache.has(delivery.roleId)
      );
    } catch {
      return false;
    }
  };
  try {
    if (
      !acceptsIdentityReactions(game) ||
      !matchingDelivery(game, delivery) ||
      !(await check(db)) ||
      !(await hasRole())
    )
      return "ineligible";
    return await refreshLinkedIdentity(userId, db, {
      key: JSON.stringify([
        guild.id,
        game.eventId,
        game.id,
        game.revision,
        delivery.teamId,
        delivery.channelId,
        delivery.messageId,
        delivery.roleId,
      ]),
      event: { id: game.eventId, guildId: guild.id },
      beforePersist: hasRole,
      check,
    });
  } catch {
    return "unavailable";
  }
}

let inFlight = 0;

/** Gateway ingestion is best-effort. A failed refresh never removes reactions. */
export async function handleEventGameIdentityReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser
) {
  return ingestEventGameIdentityReaction(reaction, user, prismaClient);
}

/** Explicit database dependency keeps gateway regression tests offline. */
export async function ingestEventGameIdentityReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
  db: EventDatabase
) {
  if (
    user.bot ||
    !reaction.message.guildId ||
    reaction.emoji.id ||
    reaction.emoji.name !== CHECK ||
    inFlight >= 16
  )
    return;
  inFlight++;
  try {
    const resolvedUser = user.partial ? await user.fetch() : user;
    if (resolvedUser.partial || resolvedUser.bot || resolvedUser.id !== user.id)
      return;
    const resolvedReaction = reaction.partial
      ? await reaction.fetch()
      : reaction;
    if (
      resolvedReaction.partial ||
      resolvedReaction.emoji.id ||
      resolvedReaction.emoji.name !== CHECK
    )
      return;
    const message = resolvedReaction.message.partial
      ? await resolvedReaction.message.fetch()
      : resolvedReaction.message;
    const guild = message.guild;
    if (
      !guild ||
      message.partial ||
      guild.id !== reaction.message.guildId ||
      message.id !== reaction.message.id ||
      message.channelId !== reaction.message.channelId ||
      message.author.id !== guild.client.user?.id
    )
      return;
    if (
      !message.embeds.some(
        (e) =>
          /^EVENT_GAME:v1:/.test(e.footer?.text ?? "") ||
          /#event-game-[a-f0-9]{64}$/.test(e.url ?? "")
      )
    )
      return;
    const games = await db.eventGame.findMany({
      where: {
        status: "SCHEDULED",
        deliveries: {
          some: {
            channelId: message.channelId,
            messageId: message.id,
            status: "READY",
          },
        },
        event: { is: { guildId: guild.id, state: { in: ["OPEN", "CLOSED"] } } },
      },
      take: 2,
    });
    if (games.length !== 1) return;
    const game = games[0];
    if (!acceptsIdentityReactions(game)) return;
    const deliveries = game.deliveries.filter(
      (d) =>
        d.status === "READY" &&
        d.channelId === message.channelId &&
        d.messageId === message.id &&
        message.embeds.some((e) => matchesAnnouncement(e, game, d, guild.id))
    );
    if (deliveries.length !== 1) return;
    const delivery = deliveries[0];
    await refreshEventGameIdentity(game, delivery, guild, user.id, db);
  } catch {
    // Unavailable Discord/DB evidence is not a reason to mutate identity.
  } finally {
    inFlight--;
  }
}
