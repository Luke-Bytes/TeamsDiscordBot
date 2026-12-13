import { fetchGuildMembers } from "../util/DiscordFailures";
import type { EventDatabase } from "./EventTransaction";
import type {
  EventTeamDiscordState,
  DiscordTeam,
} from "./EventTeamDiscordState";
import type { GuildResources } from "./EventTeamDiscordResources";
import {
  failure,
  ownedIds,
  safeOwnership,
  type EventTeamSyncFailure,
} from "./EventTeamDiscordPreflight";

export async function syncEventTeamMemberships(
  db: EventDatabase,
  state: EventTeamDiscordState,
  ctx: GuildResources,
  teams: DiscordTeam[],
  ready: Set<string>,
  failures: EventTeamSyncFailure[],
  verifyFullRoster = false
) {
  const guildId = ctx.guild.id;
  const owned = ownedIds(teams);
  const roleIds = new Set(
    teams.flatMap((team) =>
      team.discordRoleId &&
      safeOwnership(team.discordRoleId, owned) &&
      ctx.roles.has(team.discordRoleId)
        ? [team.discordRoleId]
        : []
    )
  );
  const pendingWhere = {
    event: { guildId },
    teamRoleSyncToken: { not: null, isSet: true },
  } as const;
  const pending = await db.eventSignup.findMany({
    where: pendingWhere,
    select: { id: true, discordUserId: true, teamRoleSyncToken: true },
  });
  // There is no role to revoke or assign yet. Preserve queued membership
  // work without fetching an entire confirmed roster on every failed preflight.
  if (
    !roleIds.size &&
    teams.some(
      (team) =>
        !team.deletedAt &&
        team.event.teamsConfirmedAt &&
        team.event.state !== "FINISHED"
    )
  )
    return pending.length;
  const byMember = new Map<string, typeof pending>();
  for (const row of pending) {
    const rows = byMember.get(row.discordUserId) ?? [];
    rows.push(row);
    byMember.set(row.discordUserId, rows);
  }
  // Membership reconciliation is additive: only queued work and positive
  // roster evidence may select members. Existing role holders are not a
  // source of work or revocation authority.
  const current = await state.current(guildId);
  if (!current && pending.length && roleIds.size) {
    failures.push(
      failure(
        "MEMBERSHIP_AUTHORITY_UNKNOWN",
        "No current event could be verified. Existing roles and pending work were preserved."
      )
    );
    return pending.length;
  }
  const expected = current
    ? await db.eventTeamMembership.findMany({
        where: {
          eventId: current,
          event: {
            guildId,
            state: { in: ["OPEN", "CLOSED"] },
            teamsConfirmedAt: { not: null, isSet: true },
          },
          signup: { eventId: current, status: "CONFIRMED" },
          team: { eventId: current },
        },
        select: {
          signup: { select: { discordUserId: true } },
          team: { select: { discordRoleId: true, deletedAt: true } },
        },
      })
    : [];
  const expectedByUser = new Map(
    expected
      .filter((row) => !row.team.deletedAt && row.team.discordRoleId)
      .map((row) => [row.signup.discordUserId, row.team.discordRoleId!])
  );
  for (const [id, roleId] of expectedByUser) {
    const cached = ctx.guild.members.cache.get(id);
    if (
      !byMember.has(id) &&
      (verifyFullRoster ||
        (ready.has(roleId) &&
          cached &&
          !cached.partial &&
          !cached.roles.cache.has(roleId)))
    )
      byMember.set(id, []);
  }
  const members = await fetchGuildMembers(ctx.guild, [...byMember.keys()]);
  for (const [userId, rows] of byMember) {
    try {
      const outcome = members.get(userId);
      if (!outcome || outcome.status === "rejected")
        throw new Error("Member lookup failed.");
      const member = outcome.value;
      // Read authority after capturing versions and after the member fetch.
      const readMembership = async () => {
        const eventId = await state.current(guildId);
        if (eventId !== current)
          throw new Error("Current event changed during reconciliation.");
        return eventId
          ? await db.eventTeamMembership.findFirst({
              where: {
                eventId,
                event: {
                  guildId,
                  state: { in: ["OPEN", "CLOSED"] },
                  teamsConfirmedAt: { not: null, isSet: true },
                },
                signup: { eventId, discordUserId: userId, status: "CONFIRMED" },
                team: { eventId },
              },
              select: {
                team: {
                  select: { id: true, discordRoleId: true, deletedAt: true },
                },
              },
            })
          : null;
      };
      const membership = await readMembership();
      const desiredRole =
        membership?.team && !membership.team.deletedAt
          ? membership.team.discordRoleId
          : null;
      const desiredReady =
        desiredRole != null &&
        ready.has(desiredRole) &&
        roleIds.has(desiredRole);
      if (member) {
        // A failed readiness check is not a membership change. In particular,
        // a correctly assigned role remains correct even if its channels fail.
        if (membership && !membership.team.deletedAt && !desiredReady)
          throw new Error("Desired team resources not ready.");
        // Only report conflicts for members selected by the roster or queue.
        // Never remove existing roles or grant a conflicting second team role.
        const revocationRequired = [...roleIds].some(
          (id) => member.roles.cache.has(id) && id !== desiredRole
        );
        if (revocationRequired) {
          failures.push(
            failure(
              "MEMBERSHIP_REVOCATION_HELD",
              "Existing team access conflicts with the saved assignment. Review the member's roles manually.",
              undefined,
              undefined,
              undefined,
              false
            )
          );
          continue;
        }
        if (desiredReady && !member.roles.cache.has(desiredRole)) {
          const latest = await readMembership();
          if (
            latest?.team.deletedAt ||
            latest?.team.discordRoleId !== desiredRole
          )
            throw new Error("Membership changed before role assignment.");
          await member.roles.add(
            desiredRole,
            "Reconcile standalone event team access"
          );
        }
      }
      if (rows.length)
        await db.eventSignup.updateMany({
          where: {
            OR: rows.map((row) => ({
              id: row.id,
              teamRoleSyncToken: row.teamRoleSyncToken,
            })),
          },
          data: { teamRoleSyncToken: null },
        });
    } catch {
      failures.push(
        failure(
          "MEMBERSHIP_PENDING",
          `Team access reconciliation pending for member ${userId}.`
        )
      );
    }
  }
  return db.eventSignup.count({ where: pendingWhere });
}
