import {
  db,
  eventTeamTest,
  check,
  equal,
  rejects,
  uuid,
  mockMinecraft,
  restoreMinecraft,
} from "./mongoFixtures";
import { updatePlayerIdentityAndEventSignups } from "../../src/logic/EventIdentitySync";
import { eventService as events } from "../../src/logic/EventService";
import { eventGameService as games } from "../../src/logic/EventGameService";
import {
  closeAvailability,
  cancelAvailability,
} from "../../src/logic/EventGameAvailability";
import {
  gameAnnouncement,
  publishEventGame,
  recoverEventGameDelivery,
  type EventGameDeliveryIO,
} from "../../src/logic/EventGameDiscord";
import { gameStatistics, gameCsv } from "../../src/logic/EventGameReports";
import { liveRoster, swapRosterPlayer } from "../../src/logic/EventGameRoster";
import {
  effectiveRoster,
  rosterLocked,
} from "../../src/logic/EventGameRosterState";
import {
  claimAttendanceReminder,
  reminderClaimed,
} from "../../src/logic/EventGameReminders";
import type { Guild, TextChannel } from "discord.js";
import type { EventGameDelivery, EventSignup } from "@prisma/client";

const guildId = "event-game-integration";
const actor = "organiser";
const guild = { id: guildId } as Guild;
async function setup(suffix: string) {
  const event = await events.create(guildId + "-" + suffix, actor, {
    title: "Event games " + suffix,
    description: "Test",
    terms: "Agree",
  });
  await events.open(event.guildId, event.id);
  const teams = await Promise.all(
    ["Eggs", "Wized", "Meramii", "Banting"].map((name, i) =>
      db.eventTeam.create({
        data: {
          eventId: event.id,
          name,
          nameKey: name.toLowerCase(),
          discordRoleId: suffix + "-role-" + i,
          discordTextChannelId: suffix + "-channel-" + i,
        },
      })
    )
  );
  await db.standaloneEvent.update({
    where: { id: event.id },
    data: { teamsConfirmedAt: new Date() },
  });
  return { event, teams, guild: { ...guild, id: event.guildId } as Guild };
}
async function linkSignup(row: EventSignup) {
  return db.player.create({
    data: {
      discordSnowflake: row.discordUserId,
      primaryMinecraftAccount: row.minecraftUUID,
      latestIGN: row.minecraftUsername,
      minecraftAccounts: [row.minecraftUsername],
    },
  });
}
function input(requestId: string, sides: string, type = "OFFICIAL") {
  return {
    requestId,
    title: "Game " + requestId,
    type,
    sides,
    scheduledAt: new Date("2026-12-12T19:00:00Z"),
    map: "Coastal",
    settings: "Double",
  };
}
eventTeamTest(
  "availability-first match invites all teams and selects sides later",
  async () => {
    const { event, teams, guild } = await setup("availability-first");
    const gid = event.guildId,
      id = event.id;
    const pending = await games.schedule(gid, id, actor, {
      ...input("availability-first", ""),
      title: "",
    });
    equal(pending.sides.length, 0, "No fabricated sides");
    equal(pending.teamIds.length, 0, "No playing teams yet");
    equal(pending.deliveries.length, 4, "Every active team invited");
    equal(pending.invitedTeams.length, 4, "Invitation snapshots persisted");
    await rejects(
      games.start(gid, id, pending.number, actor),
      /Select playing sides/
    );
    await rejects(
      games.result(gid, id, pending.number, actor, { outcome: "DRAW" }),
      /Select playing sides/
    );
    const closed = await closeAvailability(guild, pending, actor, true);
    check(!rosterLocked(closed), "Legacy close does not activate reminders");
    await rejects(
      closeAvailability(guild, closed, actor, false, true),
      /incomplete/
    );
    const adopted = await closeAvailability(guild, closed, actor, true, true);
    check(
      rosterLocked(adopted),
      "Deliberate lock activates legacy availability"
    );
    equal(
      adopted.availability,
      closed.availability,
      "Legacy evidence unchanged"
    );
    equal(
      closed.availability.length,
      4,
      "Every invited team retained when closed"
    );
    const selected = await games.setSides(
      gid,
      id,
      pending.number,
      actor,
      "red=Eggs|blue=Wized"
    );
    equal(
      selected.teamIds,
      [teams[0].id, teams[1].id],
      "Only actual playing teams"
    );
    equal(selected.deliveries.length, 4, "Original delivery history retained");
    equal(selected.availability.length, 4, "Original availability retained");
    await games.start(gid, id, selected.number, actor);
    await rejects(
      games.setSides(gid, id, selected.number, actor, "Eggs|Meramii"),
      /before the game starts/
    );
    const result = await games.result(gid, id, selected.number, actor, {
      outcome: "WIN",
      winner: "red",
    });
    equal(
      gameStatistics([result]).teams.length,
      2,
      "Invited non-playing teams excluded from stats"
    );
    const legacy = await games.schedule(
      gid,
      id,
      actor,
      input("legacy-no-invited", "Eggs|Wized")
    );
    await db.$runCommandRaw({
      update: "EventGame",
      updates: [{ q: { _id: legacy.id }, u: { $unset: { invitedTeams: "" } } }],
    });
    const reread = await games.get(gid, id, legacy.number);
    equal(
      reread.sides.length,
      2,
      "Legacy games remain readable without invitedTeams"
    );
    const legacySelected = await games.setSides(
      gid,
      id,
      legacy.number,
      actor,
      "red=Eggs|blue=Wized"
    );
    equal(
      legacySelected.invitedTeams.length,
      2,
      "Legacy invite set inferred from original sides"
    );
  }
);

eventTeamTest(
  "standalone game persists alliances snapshots idempotent results and isolated event history",
  async () => {
    const { event, teams, guild } = await setup("history");
    const id = event.id,
      gid = event.guildId;
    const regularGames = await db.game.count(),
      regularParticipation = await db.gameParticipation.count(),
      regularElo = await db.eloHistory.count();
    const rows = await Promise.all(
      teams.map((team, i) =>
        db.eventSignup.create({
          data: {
            eventId: id,
            discordUserId: String(200000000000000000n + BigInt(i)),
            minecraftUUID: uuid(6000 + i),
            minecraftUsername: "MatchPlayer" + i,
            answers: { private: "not exported" },
            acceptedFormRevision: 0,
            acceptedTermsAt: new Date(),
            status: "CONFIRMED",
            queuedAt: new Date(),
          },
        })
      )
    );
    const linked = await Promise.all(rows.map(linkSignup));
    for (let i = 0; i < teams.length; i++)
      await db.eventTeamMembership.create({
        data: {
          eventId: id,
          teamId: teams[i].id,
          signupId: rows[i].id,
          kind: "PLAYER",
        },
      });
    const alliance = "red=Eggs+Meramii|blue=Wized+Banting";
    await rejects(
      games.schedule(gid, id, actor, input("invalid-type", alliance, "RANKED")),
      /PRACTICE/
    );
    await rejects(
      games.schedule(gid, id, actor, input("duplicate-team", "Eggs|Eggs")),
      /once/
    );
    const first = await games.schedule(gid, id, actor, {
      ...input("event-game-history-1", alliance),
      playersNeeded: 1,
      sidePlayersNeeded: 2,
    });
    const replay = await games.schedule(
      gid,
      id,
      actor,
      input("event-game-history-1", alliance)
    );
    equal(first.id, replay.id, "Announcement request idempotent");
    equal(
      first.sides.map((s) => s.teams.length),
      [2, 2],
      "Allied sides persisted"
    );
    equal(first.number, 1, "First game number");
    await rejects(events.finish(gid, id), /Resolve all/);
    await rejects(games.get("wrong-guild", id, first.number), /not found/);
    const [practice, four] = await Promise.all([
      games.schedule(
        gid,
        id,
        actor,
        input("event-game-history-2", "Eggs+Wized|Meramii", "PRACTICE")
      ),
      games.schedule(
        gid,
        id,
        actor,
        input("event-game-history-3", "Eggs|Wized|Meramii|Banting")
      ),
    ]);
    equal(
      [practice.number, four.number].sort(),
      [2, 3],
      "Concurrent schedules allocate distinct numbers"
    );
    await db.eventTeam.update({
      where: { id: teams[0].id },
      data: { name: "Renamed", nameKey: "renamed" },
    });
    equal(
      (await games.get(gid, id, first.number)).sides[0].teams[0].name,
      "Eggs",
      "Historic name preserved"
    );
    const classified = await games.classify(
      gid,
      id,
      practice.number,
      actor,
      "OFFICIAL",
      "Originally misclassified",
      practice.revision
    );
    equal(classified.type, "OFFICIAL", "Classification corrected");
    check(
      classified.audit.some(
        (a) => a.action === "CLASSIFICATION" && a.previous === "PRACTICE"
      ),
      "Classification audit previous value persisted"
    );
    const official = await games.list(gid, id, { type: "OFFICIAL" });
    equal(official.length, 3, "Query by type");
    const result = await games.result(gid, id, first.number, actor, {
      outcome: "WIN",
      winner: "red",
    });
    equal(result.status, "COMPLETED", "Result without start");
    equal(result.actualStartAt, null, "No fabricated actual start");
    equal(result.actualEndAt, null, "No fabricated actual end");
    equal(result.result?.winnerSideId, "A", "Side winner");
    const duplicate = await games.result(gid, id, first.number, actor, {
      outcome: "WIN",
      winner: "A",
    });
    equal(duplicate.revision, result.revision, "Identical result idempotent");
    await rejects(
      games.result(gid, id, first.number, actor, {
        outcome: "WIN",
        winner: "blue",
      }),
      /correction/
    );
    const corrected = await games.result(gid, id, first.number, actor, {
      outcome: "WIN",
      winner: "red",
      placements: "red|blue",
      revision: result.revision,
      reason: "Add verified placements",
    });
    equal(
      corrected.result?.placements.map((p) => p.rank),
      [1, 2],
      "Correction persisted"
    );
    await rejects(
      games.result(gid, id, first.number, actor, {
        outcome: "WIN",
        winner: "blue",
        reason: "Stale",
        revision: result.revision,
      }),
      /Game changed/
    );
    await rejects(
      closeAvailability(guild, corrected, actor, false),
      /publishing/
    );
    const closed = await closeAvailability(guild, corrected, actor, true);
    equal(
      closed.availabilityStatus,
      "CLOSED",
      "Explicit unknown snapshot finalisation"
    );
    equal(
      closed.availability.map((r) => [r.eligible.length, r.verified]),
      [
        [1, false],
        [1, false],
        [1, false],
        [1, false],
      ],
      "Unverified counts not false zero availability"
    );
    mockMinecraft([[6000, "RenamedMatch"]]);
    try {
      equal(
        (
          await updatePlayerIdentityAndEventSignups(
            linked[0],
            rows[0].minecraftUUID,
            rows[0].minecraftUUID,
            "RenamedMatch"
          )
        ).count,
        1,
        "Verified same-account rename"
      );
    } finally {
      restoreMinecraft();
    }
    const currentSignup = await db.eventSignup.findUniqueOrThrow({
      where: { id: rows[0].id },
    });
    equal(
      currentSignup.minecraftUsername,
      "RenamedMatch",
      "Active compatibility refreshed"
    );
    let current = await games.participants(
      gid,
      id,
      first.number,
      actor,
      teams[0].id,
      "RenamedMatch " + rows[1].minecraftUsername,
      true,
      closed.revision
    );
    equal(current.participationStatus, "PARTIAL", "Partial actual attendance");
    await rejects(
      games.participants(
        gid,
        id,
        first.number,
        actor,
        teams[1].id,
        rows[1].minecraftUsername,
        false,
        current.revision
      ),
      /already recorded/
    );
    current = await games.participants(
      gid,
      id,
      first.number,
      actor,
      teams[1].id,
      "none",
      false,
      current.revision
    );
    current = await games.participants(
      gid,
      id,
      first.number,
      actor,
      teams[2].id,
      rows[2].minecraftUsername,
      false,
      current.revision
    );
    current = await games.participants(
      gid,
      id,
      first.number,
      actor,
      teams[3].id,
      rows[3].minecraftUsername,
      false,
      current.revision
    );
    equal(
      current.participationStatus,
      "COMPLETE",
      "All teams explicitly recorded"
    );
    equal(
      current.participants.length,
      4,
      "No reaction requirement or duplicate participants"
    );
    equal(
      (
        await db.eventTeamMembership.findUnique({
          where: { eventId_signupId: { eventId: id, signupId: rows[1].id } },
        })
      )?.teamId,
      teams[1].id,
      "Substitution did not move roster"
    );
    await db.eventSignup.update({
      where: { id: rows[0].id },
      data: { minecraftUsername: "ChangedLater", status: "WITHDRAWN" },
    });
    await db.eventTeamMembership.deleteMany({
      where: { eventId: id, signupId: rows[0].id },
    });
    const historical = await games.get(gid, id, first.number);
    check(
      historical.participants.some(
        (p) => p.minecraftUsername === rows[0].minecraftUsername
      ),
      "Actual participant identity retained"
    );
    check(
      historical.availability.some((r) =>
        r.eligible.some(
          (p) => p.minecraftUsername === rows[0].minecraftUsername
        )
      ),
      "Eligibility snapshot retained"
    );
    const stats = gameStatistics([historical]);
    equal(stats.matches, 1, "One allied match");
    equal(
      stats.teams.filter((t) => t.wins).length,
      2,
      "Both winning allies credited"
    );
    equal(
      stats.players.length,
      4,
      "Only complete actual participant rows used"
    );
    check(
      !Object.values(gameCsv([historical])).some((csv) =>
        csv.includes("not exported")
      ),
      "Private answers never exported"
    );
    const started = await games.start(
      gid,
      id,
      four.number,
      actor,
      new Date(Date.now() - 120000)
    );
    await rejects(games.start(gid, id, four.number, actor), /scheduled/);
    const draw = await games.result(gid, id, four.number, actor, {
      outcome: "DRAW",
      placements: "A+B|C|D",
      end: new Date(),
    });
    check(
      draw.actualStartAt?.getTime() === started.actualStartAt?.getTime(),
      "Actual start retained"
    );
    equal(
      draw.result?.placements.map((p) => p.rank),
      [1, 1, 3, 4],
      "Ties stored with correct ranks"
    );
    await closeAvailability(guild, draw, actor, true);
    const abandoned = await games.result(gid, id, practice.number, actor, {
      outcome: "ABANDONED",
      notes: "Host unavailable",
    });
    await cancelAvailability(gid, abandoned, actor, "No game played");
    const latest = await games.get(gid, id, first.number);
    // Either correction serialises before finish or finish makes the correction read-only.
    const outcomes = await Promise.allSettled([
      games.result(gid, id, first.number, actor, {
        outcome: "FORFEIT",
        winner: "red",
        forfeits: "blue",
        reason: "Verified forfeit",
        revision: latest.revision,
      }),
      events.finish(gid, id),
    ]);
    check(
      outcomes[1].status === "fulfilled",
      "Finish resolves only finalised games"
    );
    const finished = await events.get(gid, id);
    equal(finished.state, "FINISHED", "Event finished");
    await rejects(
      games.classify(
        gid,
        id,
        first.number,
        actor,
        "PRACTICE",
        "Late correction",
        latest.revision
      ),
      /active/
    );
    const after = await games.get(gid, id, first.number);
    equal(
      after.participants.length,
      4,
      "Historical participants survive finish"
    );
    await db.eventTeam.updateMany({
      where: { eventId: id },
      data: { discordRoleId: null, discordTextChannelId: null },
    });
    equal(
      (await games.get(gid, id, first.number)).sides[0].teams[0].name,
      "Eggs",
      "History survives resource cleanup"
    );
    equal(
      await db.game.count(),
      regularGames,
      "Normal Game collection unaffected"
    );
    equal(
      await db.gameParticipation.count(),
      regularParticipation,
      "Normal GameParticipation unaffected"
    );
    equal(await db.eloHistory.count(), regularElo, "Normal Elo unaffected");
  }
);
eventTeamTest(
  "standalone match publication persists checkpoints recovers exact messages and freezes verified reactions",
  async () => {
    const { event, teams } = await setup("delivery");
    const gid = event.guildId,
      id = event.id;
    const player = await db.eventSignup.create({
      data: {
        eventId: id,
        discordUserId: "200000000000000010",
        minecraftUUID: uuid(6010),
        minecraftUsername: "ReactedPlayer",
        answers: {},
        acceptedFormRevision: 0,
        acceptedTermsAt: new Date(),
        status: "CONFIRMED",
        queuedAt: new Date(),
      },
    });
    await linkSignup(player);
    await db.eventTeamMembership.create({
      data: {
        eventId: id,
        teamId: teams[0].id,
        signupId: player.id,
        kind: "PLAYER",
      },
    });
    const game = await games.schedule(
      gid,
      id,
      actor,
      input("event-game-delivery", "Eggs|Wized|Meramii")
    );
    const sent = new Map<string, number>(),
      messages = new Map<string, any>();
    const reactors = new Set([player.discordUserId]);
    let failSeed = true,
      failFetch = true,
      failValidation = true;
    const buildMessage = (d: EventGameDelivery) => ({
      author: { id: "bot" },
      embeds: [gameAnnouncement(game, d, gid).toJSON()],
      react: async () => {
        if (d.teamId === teams[0].id && failSeed)
          throw new Error("Seed failure");
      },
      reactions: {
        cache: {
          find: () => ({
            emoji: { name: "✅", id: null },
            users: {
              fetch: async () =>
                new Map([...reactors].map((id) => [id, { id, bot: false }])),
            },
          }),
        },
      },
    });
    const channel = (d: EventGameDelivery) =>
      ({
        isTextBased: () => true,
        isThread: () => false,
        messages: {
          fetch: async (arg: any) => {
            if (
              typeof arg === "object" &&
              d.teamId === teams[1].id &&
              failFetch
            )
              throw new Error("Fetch failure");
            return messages.get(typeof arg === "string" ? arg : arg.message);
          },
        },
      }) as unknown as TextChannel;
    const fakeGuild = {
      id: gid,
      client: { user: { id: "bot" } },
      channels: {
        fetch: async (channelId: string) =>
          channel(game.deliveries.find((d) => d.channelId === channelId)!),
      },
    } as unknown as Guild;
    const io: EventGameDeliveryIO = {
      validate: async (_guild, _g, ds) => {
        if (failValidation) throw new Error("Invalid destination");
        return new Map(ds.map((d) => [d.teamId, channel(d)]));
      },
      send: async (_guild, _g, d) => {
        sent.set(d.teamId, (sent.get(d.teamId) ?? 0) + 1);
        const messageId = "message-" + d.teamId;
        messages.set(messageId, buildMessage(d));
        if (d.teamId === teams[1].id)
          throw new Error("Ambiguous POST after send");
        return messageId;
      },
    };
    await rejects(publishEventGame(fakeGuild, game, io), /Invalid destination/);
    equal(sent.size, 0, "All destinations validated before sends");
    failValidation = false;
    await Promise.all([
      publishEventGame(fakeGuild, game, io),
      publishEventGame(fakeGuild, game, io),
    ]);
    let current = await games.get(gid, id, game.number);
    equal(
      [...sent.values()],
      [1, 1, 1],
      "Concurrent publication sends each team exactly once"
    );
    equal(
      current.deliveries.map((d) => d.status),
      ["SENT", "SENDING", "READY"],
      "Seed failure and uncertain POST independently checkpointed"
    );
    await rejects(
      closeAvailability(fakeGuild, current, actor, false),
      /uncertain delivery/
    );
    await rejects(
      recoverEventGameDelivery(
        fakeGuild,
        current,
        teams[1].id,
        "message-" + teams[0].id,
        actor,
        io
      ),
      /not the exact/
    );
    current = await recoverEventGameDelivery(
      fakeGuild,
      current,
      teams[1].id,
      "message-" + teams[1].id,
      actor,
      io
    );
    equal(current.deliveries[1].status, "READY", "Exact bot message recovered");
    failSeed = false;
    current = await publishEventGame(fakeGuild, current, io);
    equal(
      current.deliveries.map((d) => d.status),
      ["READY", "READY", "READY"],
      "Reaction retry completes without new sends"
    );
    equal([...sent.values()], [1, 1, 1], "No resend after recovery");
    current = await closeAvailability(fakeGuild, current, actor, false, true);
    check(!rosterLocked(current), "Incomplete lock has no activation");
    equal(
      current.availabilityStatus,
      "CLOSING",
      "Unverified reaction requires retry"
    );
    equal(
      current.availability[0].available.length,
      1,
      "Confirmed playing reactor captured"
    );
    equal(
      current.availability[1].verified,
      false,
      "Fetch failure not zero verified"
    );
    await db.eventSignup.update({
      where: { id: player.id },
      data: { status: "WITHDRAWN", minecraftUsername: "Renamed" },
    });
    failFetch = false;
    current = await closeAvailability(fakeGuild, current, actor, false, true);
    equal(current.availabilityStatus, "CLOSED", "Retry completes snapshot");
    check(rosterLocked(current), "Verified closing retry activates roster");
    equal(
      current.availability[0].available[0].minecraftUsername,
      "ReactedPlayer",
      "Verified snapshot frozen across retry and withdrawal"
    );
    const frozen = current.availability;
    const substitutes = await Promise.all(
      [6011, 6012].map(async (n) => {
        const signup = await db.eventSignup.create({
          data: {
            eventId: id,
            discordUserId: "20000000000000" + n,
            minecraftUUID: uuid(n),
            minecraftUsername: "Late" + n,
            answers: {},
            acceptedFormRevision: 0,
            acceptedTermsAt: new Date(),
            status: "CONFIRMED",
            queuedAt: new Date(),
          },
        });
        await linkSignup(signup);
        await db.eventTeamMembership.create({
          data: {
            eventId: id,
            teamId: teams[0].id,
            signupId: signup.id,
            kind: "PLAYER",
          },
        });
        reactors.add(signup.discordUserId);
        return signup;
      })
    );
    const repeated = await closeAvailability(
      fakeGuild,
      current,
      actor,
      false,
      true
    );
    equal(repeated.revision, current.revision, "Repeat lock is idempotent");
    equal(
      repeated.availability,
      frozen,
      "Late checkmarks do not change frozen evidence"
    );
    const live = (await liveRoster(fakeGuild, current, [teams[0].id]))[0];
    equal(live.inconsistent.length, 1, "Withdrawn signup identity flagged");
    equal(
      live.substitutes.length,
      2,
      "Late current eligible checkmarks are substitutes"
    );
    const swaps = await Promise.allSettled(
      substitutes.map((s) =>
        swapRosterPlayer(
          fakeGuild,
          current,
          actor,
          player.discordUserId,
          s.discordUserId
        )
      )
    );
    equal(
      swaps.filter((r) => r.status === "fulfilled").length,
      1,
      "Only one conflicting swap commits"
    );
    current = await games.get(gid, id, game.number);
    equal(
      current.availability,
      frozen,
      "Swap preserves the original frozen snapshot"
    );
    equal(current.participants, [], "Swap does not record participation");
    const roster = effectiveRoster(current);
    check(
      roster.length === 1 &&
        substitutes.some((s) => s.id === roster[0].signupId),
      "Exactly one replacement"
    );
    await rejects(
      swapRosterPlayer(
        fakeGuild,
        current,
        actor,
        player.discordUserId,
        substitutes[0].discordUserId
      ),
      /Unknown or ambiguous/
    );
    const voiceId = "delivery-team-voice";
    await db.eventTeam.update({
      where: { id: teams[0].id },
      data: { discordVoiceChannelId: voiceId },
    });
    const at = () => new Date(current.scheduledAt.getTime() - 5 * 60_000);
    const claims = await Promise.all(
      [1, 2].map(() =>
        claimAttendanceReminder(
          gid,
          current,
          teams[0].id,
          roster,
          teams[0].discordTextChannelId!,
          voiceId,
          at
        )
      )
    );
    equal(
      claims.filter(Boolean).length,
      1,
      "Competing reminders acquire one durable claim"
    );
    current = await games.get(gid, id, game.number);
    check(
      reminderClaimed(current, teams[0].id),
      "Claim survives a fresh database read"
    );
    equal(
      await claimAttendanceReminder(
        gid,
        current,
        teams[0].id,
        roster,
        teams[0].discordTextChannelId!,
        voiceId,
        at
      ),
      null,
      "Ambiguous claimed delivery never retries"
    );
    await games.result(gid, id, game.number, actor, { outcome: "VOID" });
    await events.finish(gid, id);
  }
);
eventTeamTest(
  "standalone event finish serialises against concurrent match creation",
  async () => {
    const { event } = await setup("race");
    const [created, finished] = await Promise.allSettled([
      games.schedule(
        event.guildId,
        event.id,
        actor,
        input("event-game-race", "Eggs|Wized")
      ),
      events.finish(event.guildId, event.id),
    ]);
    check(
      created.status !== finished.status,
      "Creation and finish cannot both commit"
    );
    const state = await events.get(event.guildId, event.id);
    const rows = await games.list(event.guildId, event.id);
    if (created.status === "fulfilled") {
      equal(state.state, "OPEN", "Unresolved game blocks finish");
      equal(rows.length, 1, "Scheduled match retained");
    } else {
      equal(state.state, "FINISHED", "Finish prevents later creation");
      equal(rows.length, 0, "No orphan game");
    }
  }
);
