import type { EventSignup } from "@prisma/client";
import {
  db,
  eventTeamTest as test,
  check,
  equal,
  player,
} from "./mongoFixtures";
import { eventService } from "../../src/logic/EventService";
import { eventTeamService } from "../../src/logic/EventTeamService";
import { EventTeamDiscordSync } from "../../src/logic/EventTeamDiscordSync";
import {
  syncReturningEventMember,
  syncEventDiscord,
} from "../../src/logic/EventDiscordSync";
import { parseCheckpoint } from "../../src/logic/EventTeamDiscordResources";
import { createEventDiscordFixture } from "../framework/eventTeamDiscordFixture";

test("event team Discord checkpoints and exact audit recovery and token reconciliation and finished cleanup persist in MongoDB", async () => {
  const guildId = "event-discord-team-integration";
  const f = createEventDiscordFixture(guildId);
  try {
    const players = await Promise.all([2861, 2862, 2863].map((n) => player(n)));
    const event = await eventService.create(
      guildId,
      players[0].discordSnowflake,
      {
        title: "Discord provisioning test",
        description: "Mock Discord only",
        terms: "Agree",
      }
    );
    await eventService.open(guildId, event.id);
    const signups: EventSignup[] = [];
    for (const p of players) {
      signups.push(
        await eventService.signup(guildId, event.id, p.discordSnowflake, {
          answers: {},
          formRevision: event.formRevision,
          acceptedTerms: true,
        })
      );
      f.addMember(p.discordSnowflake, ["unrelated"]);
    }
    const alpha = await eventTeamService.create(guildId, event.id, {
      name: "Alpha",
    });
    const beta = await eventTeamService.create(guildId, event.id, {
      name: "Beta",
    });
    await eventTeamService.assign(
      guildId,
      event.id,
      alpha.id,
      signups[0].id,
      "PLAYING_CAPTAIN"
    );
    await eventTeamService.assign(
      guildId,
      event.id,
      beta.id,
      signups[1].id,
      "NON_PLAYING_CAPTAIN"
    );
    await eventTeamService.assign(guildId, event.id, beta.id, signups[2].id);
    await eventTeamService.confirm(guildId, event.id);
    const sync = new EventTeamDiscordSync(db, f.create);
    f.beforeCreate = async (request: { reason: string }) => {
      const teamId = request.reason.split(":")[1];
      const team = await db.eventTeam.findUniqueOrThrow({
        where: { id: teamId },
      });
      check(
        parseCheckpoint(team.resourceOperation).pending?.token ===
          request.reason.split(":").at(-1),
        "Creation intent committed before Discord POST"
      );
    };
    let lost = false;
    f.afterCreate = async () => {
      if (!lost) {
        lost = true;
        throw new Error("Lost Discord creation response");
      }
    };
    const partial = await sync.sync(f.client, guildId, event.id);
    check(
      partial.databaseConfirmed &&
        !partial.complete &&
        partial.uncertainOperations.length === 1,
      "Confirmation committed; unknown creation retained"
    );
    const uncertain = partial.uncertainOperations[0];
    const checkpoint = await db.eventTeam.findUniqueOrThrow({
      where: { id: uncertain.teamId! },
    });
    equal(
      parseCheckpoint(checkpoint.resourceOperation).pending?.token,
      uncertain.token,
      "Exact persisted operation token"
    );
    const knownId = f.audit.find((entry: { reason: string }) =>
      entry.reason.endsWith(uncertain.token!)
    ).targetId;
    f.afterCreate = undefined;
    const ready = await new EventTeamDiscordSync(db, f.create).sync(
      f.client,
      guildId,
      event.id
    );
    check(
      ready.complete &&
        ready.databaseConfirmed &&
        ready.pendingMemberships === 0,
      "Restart recovered exact audit resource and provisioned remaining teams"
    );
    const a = await db.eventTeam.findUniqueOrThrow({ where: { id: alpha.id } });
    const b = await db.eventTeam.findUniqueOrThrow({ where: { id: beta.id } });
    equal(
      (
        await db.eventTeam.findUniqueOrThrow({
          where: { id: uncertain.teamId! },
        })
      ).discordRoleId,
      knownId,
      "Audit recovery reused exact role"
    );
    equal(f.requests.length, 6, "Only six resource creations across restart");
    check(
      f.memberMap
        .get(players[0].discordSnowflake)
        .roles.cache.has(a.discordRoleId),
      "Playing captain assigned"
    );
    check(
      f.memberMap
        .get(players[1].discordSnowflake)
        .roles.cache.has(b.discordRoleId),
      "Non-playing captain assigned"
    );
    await eventTeamService.transfer(guildId, event.id, signups[2].id, alpha.id);
    const before = f.operations.length;
    const held = await sync.sync(f.client, guildId, event.id);
    check(
      !held.complete &&
        held.failures.some(
          (issue) => issue.code === "MEMBERSHIP_REVOCATION_HELD"
        ) &&
        f.memberMap
          .get(players[2].discordSnowflake)
          .roles.cache.has(b.discordRoleId) &&
        !f.memberMap
          .get(players[2].discordSnowflake)
          .roles.cache.has(a.discordRoleId),
      "Transfer held without removing or granting a conflicting role"
    );
    // An organiser must remove old access manually during incident containment.
    f.memberMap
      .get(players[2].discordSnowflake)
      .roles.cache.delete(b.discordRoleId);
    let tokenChanged = false;
    f.onRoleChange = async (
      userId: string,
      roleId: string,
      operation: string
    ) => {
      if (
        !tokenChanged &&
        userId === players[2].discordSnowflake &&
        operation === "add" &&
        roleId === a.discordRoleId
      ) {
        tokenChanged = true;
        await db.eventSignup.update({
          where: { id: signups[2].id },
          data: { teamRoleSyncToken: "newer-version" },
        });
      }
    };
    const transfer = await sync.sync(f.client, guildId, event.id);
    check(!transfer.complete, "New membership operation still pending");
    equal(
      (await db.eventSignup.findUniqueOrThrow({ where: { id: signups[2].id } }))
        .teamRoleSyncToken,
      "newer-version",
      "Compare-and-clear preserves newer token"
    );
    const operations = f.operations.slice(before);
    check(
      !operations.includes(
        `remove:${players[2].discordSnowflake}:${b.discordRoleId}`
      ) &&
        operations.includes(
          `add:${players[2].discordSnowflake}:${a.discordRoleId}`
        ),
      "Grant new role only after manual removal of old access"
    );
    f.onRoleChange = undefined;
    check(
      (await sync.sync(f.client, guildId, event.id)).complete,
      "New pending token reconciled"
    );
    // Returning member route must not depend on eventParticipantRole; all
    // resources already exist, so the singleton uses no creation transport.
    f.addMember(players[0].discordSnowflake, ["unrelated"]);
    await syncReturningEventMember(
      f.client,
      guildId,
      players[0].discordSnowflake
    );
    check(
      f.memberMap
        .get(players[0].discordSnowflake)
        .roles.cache.has(a.discordRoleId),
      "Shared reconciliation restores a returning member without participant role"
    );
    equal(
      (await db.eventSignup.findUniqueOrThrow({ where: { id: signups[0].id } }))
        .teamRoleSyncToken,
      null,
      "Rejoin token acknowledged"
    );
    await eventService.finish(guildId, event.id);
    f.failDelete.add(a.discordTextChannelId);
    await syncEventDiscord(f.client, guildId);
    equal(
      (await db.eventTeam.findUniqueOrThrow({ where: { id: alpha.id } }))
        .discordTextChannelId,
      a.discordTextChannelId,
      "Failed cleanup retains exact owned ID"
    );
    f.failDelete.clear();
    await syncEventDiscord(f.client, guildId);
    const historic = await db.eventTeam.findMany({
      where: { eventId: event.id },
      include: { memberships: true },
    });
    check(
      historic.every(
        (team) =>
          !team.discordRoleId &&
          !team.discordTextChannelId &&
          !team.discordVoiceChannelId
      ),
      "Cleanup clears only definitively deleted IDs"
    );
    equal(
      historic.reduce((count, team) => count + team.memberships.length, 0),
      3,
      "Historical memberships preserved"
    );
    check(
      f.channelMap.has(f.category.id) && f.roleMap.has("unrelated"),
      "Configured category and unrelated role preserved"
    );
  } finally {
    f.restore();
  }
});
