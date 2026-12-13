import type { EventGame, EventGameDelivery } from "@prisma/client";
import type {
  MessageReaction,
  PartialMessageReaction,
  PartialUser,
  User,
} from "discord.js";
import { prismaClient } from "../database/prismaClient";
import { CHECK, matchesAnnouncement } from "./EventGameDiscord";
import { refreshLinkedIdentity } from "./EventIdentityRefresh";
import { rosterLocked, verifiedRosterTeam } from "./EventGameRosterState";
import { parseCheckpoint, reservedResource } from "./EventTeamDiscordResources";
import type { EventTransaction } from "./EventTransaction";

function accepting(game: EventGame) {
  return (
    game.status === "SCHEDULED" &&
    (game.availabilityStatus === "OPEN" || rosterLocked(game))
  );
}

async function eligible(
  db: EventTransaction,
  game: EventGame,
  delivery: EventGameDelivery,
  guildId: string,
  userId: string
) {
  const event = await db.standaloneEvent.findFirst({
    where: { id: game.eventId, guildId, state: { in: ["OPEN", "CLOSED"] } },
    select: { id: true },
  });
  if (
    !event ||
    reservedResource(delivery.channelId) ||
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

export async function refreshEventGameIdentity(
  game: EventGame,
  delivery: EventGameDelivery,
  guildId: string,
  userId: string
) {
  if (
    !accepting(game) ||
    !(await eligible(prismaClient, game, delivery, guildId, userId))
  )
    return;
  await refreshLinkedIdentity(userId, prismaClient, async (tx) => {
    const current = await tx.eventGame.findUnique({ where: { id: game.id } });
    if (!current || !accepting(current) || current.revision !== game.revision)
      return false;
    const matching = current.deliveries.filter(
      (d) =>
        d.teamId === delivery.teamId &&
        d.status === "READY" &&
        d.messageId === delivery.messageId &&
        d.channelId === delivery.channelId &&
        d.roleId === delivery.roleId
    );
    return (
      matching.length === 1 &&
      eligible(tx, current, matching[0], guildId, userId)
    );
  });
}

let inFlight = 0;

/** Gateway ingestion is best-effort. A failed refresh never removes reactions. */
export async function handleEventGameIdentityReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser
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
    if (user.partial && (await user.fetch()).bot) return;
    const message = reaction.message.partial
      ? await reaction.message.fetch()
      : reaction.message;
    const guild = message.guild;
    if (!guild || message.author.id !== guild.client.user?.id) return;
    if (
      !message.embeds.some(
        (e) =>
          /^EVENT_GAME:v1:/.test(e.footer?.text ?? "") ||
          /#event-game-[a-f0-9]{64}$/.test(e.url ?? "")
      )
    )
      return;
    const games = await prismaClient.eventGame.findMany({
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
    if (!accepting(game)) return;
    const deliveries = game.deliveries.filter(
      (d) =>
        d.status === "READY" &&
        d.channelId === message.channelId &&
        d.messageId === message.id &&
        message.embeds.some((e) => matchesAnnouncement(e, game, d, guild.id))
    );
    if (deliveries.length !== 1) return;
    const delivery = deliveries[0];
    await refreshEventGameIdentity(game, delivery, guild.id, user.id);
  } catch {
    // Unavailable Discord/DB evidence is not a reason to mutate identity.
  } finally {
    inFlight--;
  }
}
