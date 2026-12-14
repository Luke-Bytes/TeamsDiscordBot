import type {
  EventGame,
  EventGameType,
  EventGameStatus,
  Prisma,
} from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import { EventRequestError } from "./EventRequestError";
import { projectActiveSignupIdentities } from "./EventIdentityRefresh";
import { escapeText } from "../util/Utils";
import { gameRooms, roomAuditAction } from "./EventGameRoomState";
import { withEventVoiceMutation } from "./EventVoiceMoveClaim";
import {
  guestRoster,
  overlaps,
  participantTeams,
  preserveParticipantIdentity,
  sameRosterIdentity,
} from "./EventGameRosterState";
import {
  eventTransaction,
  lockEvent,
  type EventTransaction,
} from "./EventTransaction";
import {
  gameType,
  invitedGameTeams,
  parseGameSides,
  parseGameResult,
  resolveGameTeam,
  resolveParticipants,
  type ResultInput,
} from "./EventGameRules";

export interface ScheduleGame {
  requestId: string;
  title: string;
  type: string;
  sides: string;
  scheduledAt: Date;
  map: string;
  settings: string;
  playersNeeded?: number | null;
  sidePlayersNeeded?: number | null;
}
export const activeGameStatuses: EventGameStatus[] = [
  "SCHEDULED",
  "IN_PROGRESS",
];
export async function assertEventGamesReadyToFinish(
  tx: EventTransaction,
  eventId: string
) {
  if (
    await tx.eventGame.count({
      where: {
        eventId,
        OR: [
          { status: { in: activeGameStatuses } },
          { availabilityStatus: { in: ["OPEN", "CLOSING"] } },
        ],
      },
    })
  )
    throw new EventRequestError(
      "Resolve all scheduled/in-progress event games and close or cancel their availability before finishing."
    );
  const games = await tx.eventGame.findMany({
    where: { eventId, audit: { some: { action: roomAuditAction } } },
    select: { audit: true },
  });
  if (games.some((game) => gameRooms(game).length))
    throw new EventRequestError(
      "Clear remaining temporary game rooms with /event-game rooms before finishing."
    );
}
export function audit(
  action: string,
  actor: string,
  reason?: string | null,
  previous?: unknown,
  next?: unknown
) {
  return {
    action,
    actor,
    at: new Date(),
    reason: reason || null,
    ...(previous === undefined
      ? {}
      : {
          previous: JSON.parse(
            JSON.stringify(previous)
          ) as Prisma.InputJsonValue,
        }),
    ...(next === undefined
      ? {}
      : { next: JSON.parse(JSON.stringify(next)) as Prisma.InputJsonValue }),
  };
}
export function assertGameRevision(game: EventGame, revision: number) {
  if (game.revision !== revision)
    throw new EventRequestError("Game changed; view it again before retrying.");
}
export class EventGameService {
  constructor(private readonly db = prismaClient) {}
  async get(guildId: string, eventId: string, number: number) {
    const game = await this.db.eventGame.findFirst({
      where: { eventId, number, event: { guildId } },
    });
    if (!game) throw new EventRequestError("Game not found in this event.");
    return game;
  }
  async current(guildId: string, eventId: string) {
    const game = await this.db.eventGame.findFirst({
      where: {
        eventId,
        event: { guildId },
        status: { in: activeGameStatuses },
      },
      orderBy: { number: "desc" },
    });
    if (!game)
      throw new EventRequestError(
        "No current event game. Announce a game first or specify its game number."
      );
    return game;
  }
  async list(
    guildId: string,
    eventId: string,
    where: Prisma.EventGameWhereInput = {}
  ) {
    return this.db.eventGame.findMany({
      where: { AND: [{ eventId, event: { guildId } }, where] },
      orderBy: { number: "desc" },
    });
  }
  async mutate<T>(
    guildId: string,
    eventId: string,
    number: number,
    work: (tx: EventTransaction, game: EventGame) => Promise<T>
  ) {
    return eventTransaction(
      this.db,
      async (tx) => {
        const event = await lockEvent(tx, guildId, eventId);
        if (!["OPEN", "CLOSED"].includes(event.state))
          throw new EventRequestError("Only active events can change games.");
        const game = await tx.eventGame.findUnique({
          where: { eventId_number: { eventId, number } },
        });
        if (!game) throw new EventRequestError("Game not found in this event.");
        return work(tx, game);
      },
      7
    );
  }
  async schedule(
    guildId: string,
    eventId: string,
    actor: string,
    input: ScheduleGame
  ) {
    const type = gameType(input.type);
    if (
      input.title.length > 150 ||
      !input.map.trim() ||
      input.map.length > 100 ||
      input.settings.length > 1200 ||
      !Number.isFinite(input.scheduledAt.getTime())
    )
      throw new EventRequestError(
        "Provide a map, valid scheduled time and settings within the limits."
      );
    for (const target of [input.playersNeeded, input.sidePlayersNeeded])
      if (
        target != null &&
        (!Number.isInteger(target) || target < 1 || target > 1000)
      )
        throw new EventRequestError(
          "Readiness targets must be positive whole numbers (up to 1000)."
        );
    return eventTransaction(
      this.db,
      async (tx) => {
        const event = await lockEvent(tx, guildId, eventId);
        if (
          !["OPEN", "CLOSED"].includes(event.state) ||
          !event.teamsConfirmedAt
        )
          throw new EventRequestError(
            "Confirm the active event teams before announcing games."
          );
        const existing = await tx.eventGame.findUnique({
          where: { requestId: input.requestId },
        });
        if (existing) {
          if (existing.eventId !== eventId)
            throw new EventRequestError("Request belongs to another event.");
          return existing;
        }
        const teams = await tx.eventTeam.findMany({ where: { eventId } });
        const sides = input.sides.trim()
          ? parseGameSides(input.sides, teams)
          : [];
        const invitedTeams = sides.length
          ? sides.flatMap((s) => s.teams)
          : teams
              .filter((t) => !t.deletedAt)
              .map((t) => ({ teamId: t.id, name: t.name }));
        if (invitedTeams.length < 2)
          throw new EventRequestError(
            "At least two active event teams are required."
          );
        const displayLength =
          escapeText(input.title).length +
          escapeText(input.map).length +
          escapeText(input.settings).length +
          invitedTeams.reduce((sum, t) => sum + escapeText(t.name).length, 0);
        if (escapeText(input.title).length > 220 || displayLength > 4500)
          throw new EventRequestError(
            "Announcement text exceeds Discord limits; shorten the game title or settings."
          );
        const teamIds = sides.flatMap((s) => s.teams.map((t) => t.teamId));
        const deliveries = invitedTeams.map(({ teamId }) => {
          const team = teams.find((t) => t.id === teamId)!;
          if (!team.discordRoleId || !team.discordTextChannelId)
            throw new EventRequestError(
              "Sync all participating team roles and channels before announcing."
            );
          return {
            teamId,
            roleId: team.discordRoleId,
            channelId: team.discordTextChannelId,
            status: "PENDING" as const,
          };
        });
        if (
          new Set(deliveries.map((d) => d.roleId)).size !== deliveries.length ||
          new Set(deliveries.map((d) => d.channelId)).size !== deliveries.length
        )
          throw new EventRequestError(
            "Participating teams share a Discord resource; repair team resources first."
          );
        const last = await tx.eventGame.findFirst({
          where: { eventId },
          orderBy: { number: "desc" },
          select: { number: true },
        });
        return tx.eventGame.create({
          data: {
            eventId,
            number: (last?.number ?? 0) + 1,
            requestId: input.requestId,
            title: input.title.trim(),
            type,
            scheduledAt: input.scheduledAt,
            map: input.map.trim(),
            settings: input.settings,
            sides,
            invitedTeams,
            teamIds,
            deliveries,
            playersNeeded: input.playersNeeded,
            sidePlayersNeeded: input.sidePlayersNeeded,
            createdBy: actor,
            availability: [],
            participants: [],
            recordedTeamIds: [],
            audit: [audit("SCHEDULE", actor)],
          },
        });
      },
      7
    );
  }
  async mutateRoster<T>(
    guildId: string,
    eventId: string,
    number: number,
    work: (tx: EventTransaction, game: EventGame) => Promise<T>
  ) {
    return withEventVoiceMutation(guildId, eventId, () =>
      this.mutate(guildId, eventId, number, work)
    );
  }
  async setSides(
    guildId: string,
    eventId: string,
    number: number,
    actor: string,
    input: string,
    expectedRevision?: number
  ) {
    return this.mutateRoster(guildId, eventId, number, async (tx, g) => {
      if (expectedRevision !== undefined)
        assertGameRevision(g, expectedRevision);
      if (g.status !== "SCHEDULED" || g.result)
        throw new EventRequestError(
          "Sides can only be selected before the game starts."
        );
      if (
        g.availabilityStatus === "CLOSING" ||
        g.deliveries.some((d) => d.status === "SENDING")
      )
        throw new EventRequestError(
          "Finish closing availability or resolve uncertain delivery first."
        );
      const invited = new Set(invitedGameTeams(g).map((t) => t.teamId));
      const teams = await tx.eventTeam.findMany({ where: { eventId } });
      const sides = parseGameSides(
        input,
        teams.filter((t) => invited.has(t.id))
      );
      const teamIds = sides.flatMap((s) => s.teams.map((t) => t.teamId));
      if (JSON.stringify(sides) === JSON.stringify(g.sides)) return g;
      if (guestRoster(g).length)
        throw new EventRequestError(
          "Return individually picked guests to the pool before changing sides."
        );
      if (gameRooms(g).length)
        throw new EventRequestError(
          "Clear the current temporary rooms with /event-game rooms clear:true before changing sides."
        );
      const sideByTeam = new Map(
        sides.flatMap((s) => s.teams.map((t) => [t.teamId, s.id] as const))
      );
      const availability = g.availability.map((row) => ({
        ...row,
        eligible: row.eligible.map((p) => ({
          ...p,
          sideId: sideByTeam.get(p.teamId) ?? "",
        })),
        available: row.available.map((p) => ({
          ...p,
          sideId: sideByTeam.get(p.teamId) ?? "",
        })),
      }));
      return tx.eventGame.update({
        where: { id: g.id },
        data: {
          sides,
          invitedTeams: invitedGameTeams(g),
          teamIds,
          availability,
          revision: { increment: 1 },
          audit: { push: audit("SELECT_SIDES", actor, null, g.sides, sides) },
        },
      });
    });
  }
  async start(
    guildId: string,
    eventId: string,
    number: number,
    actor: string,
    at = new Date(),
    expectedRevision?: number
  ) {
    return this.mutateRoster(guildId, eventId, number, async (tx, g) => {
      if (expectedRevision !== undefined)
        assertGameRevision(g, expectedRevision);
      if (g.status !== "SCHEDULED")
        throw new EventRequestError("Only scheduled games can be started.");
      if (g.sides.length < 2)
        throw new EventRequestError(
          "Select playing sides with /event-game sides before starting."
        );
      if (!Number.isFinite(at.getTime()) || at > new Date())
        throw new EventRequestError(
          "Actual start must be a valid past or current time."
        );
      return tx.eventGame.update({
        where: { id: g.id },
        data: {
          status: "IN_PROGRESS",
          actualStartAt: at,
          revision: { increment: 1 },
          audit: { push: audit("START", actor) },
        },
      });
    });
  }
  async classify(
    guildId: string,
    eventId: string,
    number: number,
    actor: string,
    type: EventGameType,
    reason: string,
    revision: number
  ) {
    gameType(type);
    if (!reason.trim())
      throw new EventRequestError("A correction reason is required.");
    return this.mutate(guildId, eventId, number, async (tx, g) => {
      assertGameRevision(g, revision);
      if (g.type === type) return g;
      if (g.deliveries.some((d) => d.status === "SENDING"))
        throw new EventRequestError(
          "Resolve uncertain delivery before correcting classification."
        );
      return tx.eventGame.update({
        where: { id: g.id },
        data: {
          type,
          revision: { increment: 1 },
          audit: { push: audit("CLASSIFICATION", actor, reason, g.type, type) },
        },
      });
    });
  }
  async result(
    guildId: string,
    eventId: string,
    number: number,
    actor: string,
    input: ResultInput & {
      start?: Date | null;
      end?: Date | null;
      reason?: string | null;
      revision?: number | null;
    }
  ) {
    return this.mutateRoster(guildId, eventId, number, async (tx, g) => {
      if (
        g.sides.length < 2 &&
        ["WIN", "DRAW", "FORFEIT"].includes(input.outcome)
      )
        throw new EventRequestError(
          "Select playing sides with /event-game sides before recording a competitive result."
        );
      const parsed = parseGameResult(g.sides, input);
      const actualStartAt =
          input.start === undefined ? g.actualStartAt : input.start,
        actualEndAt = input.end === undefined ? g.actualEndAt : input.end;
      const now = new Date();
      if (
        [actualStartAt, actualEndAt].some(
          (d) => d && (!Number.isFinite(d.getTime()) || d > now)
        ) ||
        (actualStartAt && actualEndAt && actualEndAt < actualStartAt)
      )
        throw new EventRequestError(
          "Actual times must be valid, not in the future, and end must follow start."
        );
      const status: EventGameStatus =
        parsed.outcome === "CANCELLED"
          ? "CANCELLED"
          : parsed.outcome === "ABANDONED"
            ? "ABANDONED"
            : "COMPLETED";
      const old = g.result;
      const same =
        old &&
        JSON.stringify([
          old.outcome,
          old.winnerSideId,
          old.placements.map((p) => [p.sideId, p.rank]),
          old.forfeitingSideIds,
          old.notes,
          g.actualStartAt,
          g.actualEndAt,
        ]) ===
          JSON.stringify([
            parsed.outcome,
            parsed.winnerSideId,
            parsed.placements.map((p) => [p.sideId, p.rank]),
            parsed.forfeitingSideIds,
            parsed.notes,
            actualStartAt,
            actualEndAt,
          ]);
      if (same) return g;
      if (old || !activeGameStatuses.includes(g.status)) {
        if (!input.reason?.trim() || input.revision == null)
          throw new EventRequestError(
            "Result already recorded. Supply correction reason and current revision from view."
          );
        assertGameRevision(g, input.revision);
      } else if (input.revision != null) assertGameRevision(g, input.revision);
      if (g.deliveries.some((d) => d.status === "SENDING"))
        throw new EventRequestError(
          "Resolve uncertain announcement delivery first."
        );

      const result = { ...parsed, recordedBy: actor, recordedAt: now };
      return tx.eventGame.update({
        where: { id: g.id },
        data: {
          status,
          result,
          actualStartAt,
          actualEndAt,
          revision: { increment: 1 },
          audit: {
            push: audit(
              "RESULT",
              actor,
              input.reason,
              { result: old, start: g.actualStartAt, end: g.actualEndAt },
              { result, start: actualStartAt, end: actualEndAt }
            ),
          },
        },
      });
    });
  }
  async participants(
    guildId: string,
    eventId: string,
    number: number,
    actor: string,
    team: string,
    players: string,
    substitute: boolean,
    revision: number,
    reason?: string | null
  ) {
    return this.mutate(guildId, eventId, number, async (tx, g) => {
      assertGameRevision(g, revision);
      if (g.status === "CANCELLED" || g.status === "SCHEDULED")
        throw new EventRequestError(
          "Record participants after starting or recording the match result."
        );
      const playingTeams = participantTeams(g);
      const selected = resolveGameTeam(team, playingTeams);
      if (g.recordedTeamIds.includes(selected.id) && !reason?.trim())
        throw new EventRequestError(
          "Replacing a recorded team list requires a correction reason."
        );
      const [roster, memberships] = await Promise.all([
        tx.eventSignup.findMany({ where: { eventId } }),
        tx.eventTeamMembership.findMany({ where: { eventId } }),
      ]);
      const guests = guestRoster(g);
      const playersForTeam = resolveParticipants(
        players,
        await projectActiveSignupIdentities(tx, "OPEN", roster),
        memberships,
        selected.id,
        selected.sideId,
        !!selected.sideId && substitute,
        g.participants.filter((p) => p.teamId === selected.id)
      ).map((p) => {
        const previous = g.participants.find((saved) => saved === p);
        if (previous) return previous;
        p = preserveParticipantIdentity(g, p);
        if (!selected.sideId) {
          const pick = guests.find((guest) => sameRosterIdentity(guest, p));
          if (!pick)
            throw new EventRequestError(
              "Guest participants must have a saved side pick for this game."
            );
          return { ...p, sideId: pick.sideId };
        }
        if (guests.some((guest) => overlaps(guest, p)))
          throw new EventRequestError(
            "Record picked guests under their original event team."
          );
        return p;
      });
      const other = g.participants.filter((p) => p.teamId !== selected.id);
      if (
        playersForTeam.some((p) =>
          other.some(
            (o) =>
              o.signupId === p.signupId ||
              o.discordUserId === p.discordUserId ||
              o.minecraftUUID.toLowerCase() === p.minecraftUUID.toLowerCase()
          )
        )
      )
        throw new EventRequestError(
          "A participant is already recorded on another playing team."
        );
      const recordedTeamIds = [...new Set([...g.recordedTeamIds, selected.id])];
      return tx.eventGame.update({
        where: { id: g.id },
        data: {
          participants: [...other, ...playersForTeam],
          recordedTeamIds,
          participationStatus: playingTeams.every((t) =>
            recordedTeamIds.includes(t.id)
          )
            ? "COMPLETE"
            : "PARTIAL",
          revision: { increment: 1 },
          audit: {
            push: audit(
              "PARTICIPANTS",
              actor,
              reason,
              g.participants.filter((p) => p.teamId === selected.id),
              playersForTeam
            ),
          },
        },
      });
    });
  }
}
export const eventGameService = new EventGameService();
