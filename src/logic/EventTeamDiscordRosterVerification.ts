import type { Guild } from "discord.js";
import type { EventDatabase } from "./EventTransaction";
import type { EventTeamDiscordState } from "./EventTeamDiscordState";
import { fetchGuildMembers } from "../util/DiscordFailures";

export interface TeamRoleCoverage {
  teamName: string;
  expected: number;
  verified: number;
  missing: number;
  absent: number;
  unknown: number;
}

export interface EventTeamRosterVerification {
  teams: TeamRoleCoverage[];
  expected: number;
  verified: number;
  missing: number;
  absent: number;
  unknown: number;
}

/** Independent, read-only Discord readback, performed after assignment requests.
 * An acknowledged PUT, a cleared token or a cached member is not verification.
 * A changing event revision invalidates the entire snapshot. */
export async function verifyEventTeamRoster(
  db: EventDatabase,
  state: EventTeamDiscordState,
  guild: Guild,
  eventId: string
): Promise<EventTeamRosterVerification | undefined> {
  const guildId = guild.id;
  const readEvent = () =>
    db.standaloneEvent.findFirst({
      where: { id: eventId, guildId },
      select: { revision: true, state: true, teamsConfirmedAt: true },
    });
  const event = await readEvent();
  if (
    !event?.teamsConfirmedAt ||
    !["OPEN", "CLOSED"].includes(event.state) ||
    (await state.current(guildId)) !== eventId
  )
    return undefined;
  const teams = (await state.list(guildId)).filter(
    (team) => team.eventId === eventId && !team.deletedAt
  );
  const rows = (
    await db.eventTeamMembership.findMany({
      where: {
        eventId,
        event: {
          guildId,
          state: { in: ["OPEN", "CLOSED"] },
          teamsConfirmedAt: { not: null, isSet: true },
        },
        signup: { eventId, status: "CONFIRMED" },
        team: { eventId },
      },
      select: {
        signup: { select: { discordUserId: true } },
        team: { select: { id: true, discordRoleId: true, deletedAt: true } },
      },
    })
  ).filter((row) => !row.team.deletedAt);
  if (new Set(rows.map((row) => row.signup.discordUserId)).size !== rows.length)
    throw new Error("Ambiguous roster assignments.");
  const coverage = new Map(
    teams.map((team) => [
      team.id,
      {
        teamName: team.name,
        expected: 0,
        verified: 0,
        missing: 0,
        absent: 0,
        unknown: 0,
      },
    ])
  );
  const members = await fetchGuildMembers(
    guild,
    rows.map((row) => row.signup.discordUserId)
  );
  for (const row of rows) {
    const count = coverage.get(row.team.id);
    if (!count) throw new Error("Roster team changed during verification.");
    count.expected++;
    const outcome = members.get(row.signup.discordUserId);
    if (!outcome || outcome.status === "rejected") count.unknown++;
    else if (outcome.value === null) count.absent++;
    else if (
      outcome.value.id !== row.signup.discordUserId ||
      outcome.value.partial
    )
      count.unknown++;
    else if (
      row.team.discordRoleId &&
      outcome.value.roles.cache.has(row.team.discordRoleId)
    )
      count.verified++;
    else count.missing++;
  }
  const latest = await readEvent();
  if (
    !latest ||
    latest.revision !== event.revision ||
    latest.state !== event.state ||
    latest.teamsConfirmedAt?.getTime() !== event.teamsConfirmedAt.getTime() ||
    (await state.current(guildId)) !== eventId
  )
    throw new Error("Event changed during roster verification.");
  const report = {
    teams: [...coverage.values()],
    expected: rows.length,
    verified: 0,
    missing: 0,
    absent: 0,
    unknown: 0,
  };
  for (const count of report.teams) {
    report.verified += count.verified;
    report.missing += count.missing;
    report.absent += count.absent;
    report.unknown += count.unknown;
  }
  console.info(
    `event=event.team.roster_verified ${JSON.stringify({
      guildId,
      eventId,
      expected: report.expected,
      verified: report.verified,
      missing: report.missing,
      absent: report.absent,
      unknown: report.unknown,
    })}`
  );
  return report;
}
