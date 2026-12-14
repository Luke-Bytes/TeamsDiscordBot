import {
  db,
  eventTeamTest as test,
  check,
  equal,
  player,
} from "./mongoFixtures";
import type { EventSignup } from "@prisma/client";
import { Channels } from "../../src/Channels";
import { CommandHandler } from "../../src/commands/CommandHandler";
import TeamCommand from "../../src/commands/TeamCommand";
import { registerEventDraftMessageAdapter } from "../../src/commands/EventDraftCommands";
import { recoverEventDraftDisplay } from "../../src/commands/EventDraftPresentation";
import { eventDraftService } from "../../src/logic/EventDraftService";
import { setEventPickingMessageAdapter } from "../../src/logic/EventPickingOwnership";
import { eventService } from "../../src/logic/EventService";
import { eventTeamService } from "../../src/logic/EventTeamService";
import {
  EventTeamDiscordSync,
  eventTeamDiscordSync,
} from "../../src/logic/EventTeamDiscordSync";
import { GameRecoveryCoordinator } from "../../src/logic/ActiveGameRecovery";
import { createEventDraftDiscordFixture } from "../framework/eventDraftDiscordFixture";
import { MessageFlags } from "discord.js";
import { eventTeamBulkService } from "../../src/logic/EventTeamBulkService";

test("bulk manual roster command previews privately and protects captains and commits exact batch once", async () => {
  const guild = "event-bulk-workflow";
  const f = createEventDraftDiscordFixture(guild);
  const oldSync = eventTeamDiscordSync.sync;
  const oldTeam = TeamCommand.instance;
  let syncCount = 0;
  try {
    GameRecoveryCoordinator.resetForTests();
    const sync = new EventTeamDiscordSync(db, f.create);
    eventTeamDiscordSync.sync = async (...args) => {
      syncCount++;
      return sync.sync(...args);
    };
    const handler = new CommandHandler();
    handler.loadCommands();
    const players = await Promise.all(
      [2951, 2952, 2953, 2954, 2955, 2956].map((n) => player(n))
    );
    const event = await eventService.create(
      guild,
      players[0].discordSnowflake,
      {
        title: "Manual Cup",
        description: "Bulk command",
        terms: "Agree",
        capacity: 5,
      }
    );
    await eventService.open(guild, event.id);
    const rows: EventSignup[] = [];
    for (const p of players) {
      rows.push(
        await eventService.signup(guild, event.id, p.discordSnowflake, {
          answers: {},
          formRevision: event.formRevision,
          acceptedTerms: true,
        })
      );
      f.addMember(p.discordSnowflake, []);
    }
    const a = await eventTeamService.create(guild, event.id, {
      name: "Alpha",
      playingCapacity: 3,
    });
    const b = await eventTeamService.create(guild, event.id, { name: "Beta" });
    await eventTeamService.setCaptain(guild, event.id, a.id, rows[0].id);
    await eventTeamService.assign(guild, event.id, b.id, rows[2].id);
    const options = {
      team: a.id,
      players: rows
        .slice(0, 3)
        .map((r) => r.minecraftUsername)
        .join(", "),
      transfer: true,
    };
    const preview = async (values = options) => {
      const calls: { method: string; payload: any }[] = await f.slash(
        handler,
        "team",
        "bulk-assign",
        values
      );
      check(
        calls.some(
          (c) =>
            c.method === "defer" && c.payload.flags === MessageFlags.Ephemeral
        ),
        "preview is private"
      );
      return calls;
    };
    const control = (
      calls: Awaited<ReturnType<typeof preview>>,
      action: string
    ) =>
      calls
        .flatMap((c) =>
          (c.payload.components ?? []).flatMap(
            (r: any) => r.toJSON().components
          )
        )
        .find((c: any) => c.custom_id.startsWith("event_bulk:" + action + ":"))
        ?.custom_id as string | undefined;
    const invalid = await preview({
      ...options,
      players: rows[5].minecraftUsername,
    });
    check(!control(invalid, "confirm"), "reserve cannot be confirmed");
    const first = await preview();
    const cancel = control(first, "cancel");
    check(cancel, "cancel button exists");
    await f.click(handler, cancel!, "bulk");
    equal(
      await db.eventTeamMembership.count({ where: { eventId: event.id } }),
      2,
      "cancel is read-only"
    );
    const next = await preview();
    const confirm = control(next, "confirm");
    check(confirm, "confirm button exists");
    await f.click(handler, confirm!, "bulk", rows[1].discordUserId);
    equal(
      await db.eventTeamMembership.count({ where: { eventId: event.id } }),
      2,
      "another user cannot confirm"
    );
    equal(syncCount, 0, "preview does not sync");
    const outcome: { method: string; payload: any }[] = await f.click(
      handler,
      confirm!,
      "bulk"
    );
    check(
      outcome.some((c) => c.payload.content?.includes("Bulk assignment saved")),
      "registered button saved"
    );
    equal(syncCount, 1, "one reconciliation per batch");
    const members = await db.eventTeamMembership.findMany({
      where: { eventId: event.id },
    });
    equal(members.length, 3, "three saved memberships");
    check(
      members.every((m) => m.teamId === a.id),
      "all three in destination"
    );
    equal(
      members.find((m) => m.signupId === rows[0].id)?.kind,
      "PLAYING_CAPTAIN",
      "captain preserved"
    );
    await f.click(handler, confirm!, "bulk");
    equal(syncCount, 1, "replay cannot sync");
    const repeat = await preview();
    check(!control(repeat, "confirm"), "all already assigned; no confirmation");
    const late = {
      guildId: guild,
      eventId: event.id,
      teamId: b.id,
      players: rows[3].minecraftUsername,
      transfer: false,
    };
    const latePlan = await eventTeamBulkService.preview(late);
    const assign = async (participant: string) =>
      f.slash(handler, "team", "assign", { team: b.id, participant });
    const participants = rows[3].minecraftUsername + " " + rows[4].id;
    await assign(participants + " " + rows[5].minecraftUsername);
    equal(
      await db.eventTeamMembership.count({ where: { teamId: b.id } }),
      0,
      "invalid direct batch writes nothing"
    );
    const direct = await assign(participants);
    check(
      direct.some((c: any) => c.payload.content?.includes("Assigned: 2")),
      "normal assign saves two players immediately"
    );
    equal(
      await db.eventTeamMembership.count({ where: { teamId: b.id } }),
      2,
      "two assignments persisted"
    );
    equal(syncCount, 2, "direct batch reconciles once");
    await assign(participants);
    equal(syncCount, 2, "repeat does not reconcile");
    let stale = false;
    try {
      await eventTeamBulkService.confirm(late, latePlan);
    } catch (err) {
      stale = /stale/.test(String(err));
    }
    check(stale, "concurrent assignment invalidates preview");
  } finally {
    eventTeamDiscordSync.sync = oldSync;
    TeamCommand.instance = oldTeam;
    f.restore();
  }
});

test("four-team command and captain workflow persists picks provisions Discord transfers and finishes", async () => {
  const guild = "event-command-workflow";
  const f = createEventDraftDiscordFixture(guild);
  const old = {
    channel: Channels.teamPicking,
    team: TeamCommand.instance,
    sync: eventTeamDiscordSync.sync,
  };
  try {
    GameRecoveryCoordinator.resetForTests();
    Channels.teamPicking = f.channel;
    const sync = new EventTeamDiscordSync(db, f.create);
    eventTeamDiscordSync.sync = sync.sync.bind(sync);
    let handler = new CommandHandler();
    handler.loadCommands();
    registerEventDraftMessageAdapter();
    const command = async (
      group: string | null,
      action: string,
      options: Record<string, string | number | boolean> = {}
    ) => {
      const result = await f.slash(handler, group, action, options);
      check(
        f.publicResult(result),
        "Public successful command: " + group + " " + action
      );
    };
    const players = await Promise.all(
      Array.from({ length: 9 }, (_, i) => player(2901 + i))
    );
    const draftEvent = await eventService.create(
      guild,
      players[0].discordSnowflake,
      {
        title: "Command Cup",
        description: "Offline mocked Discord",
        terms: "Agree",
      }
    );
    await eventService.setQuestions(guild, draftEvent.id, [
      { id: "q", label: "Availability", type: "SHORT_TEXT", required: false },
      { id: "secret", label: "Private", type: "SHORT_TEXT", required: false },
    ]);
    await eventService.open(guild, draftEvent.id);
    const event = await eventService.get(guild, draftEvent.id);
    const signups: EventSignup[] = [];
    for (const [i, p] of players.entries()) {
      signups.push(
        await eventService.signup(guild, event.id, p.discordSnowflake, {
          answers: {
            q: i === 5 ? "LEGACYSECRET" : "Public" + i,
            secret: "HIDDEN_ANSWER",
          },
          formRevision: event.formRevision,
          acceptedTerms: true,
          ...(i === 5 ? {} : { draftDisclosureVersion: 1 }),
        })
      );
      f.addMember(p.discordSnowflake, ["unrelated"]);
    }
    for (const name of ["Alpha", "Bravo", "Charlie", "Delta"])
      await command("team", "create", { name });
    const teams = await eventTeamService.list(guild, event.id);
    equal(teams.length, 4, "Four teams created through registered command");
    for (const [i, t] of teams.entries())
      await command("team", "captain", {
        team: t.id,
        participant: signups[i].id,
        playing: i % 2 === 0,
      });
    await command("draft", "start", {
      format: "SNAKE",
      order: teams
        .slice()
        .reverse()
        .map((t) => t.id)
        .join("|"),
      questions: "1",
      publish: true,
    });
    const roles = await db.eventTeam.findMany({ where: { eventId: event.id } });
    check(
      roles.every(
        (t) =>
          t.discordRoleId && !t.discordTextChannelId && !t.discordVoiceChannelId
      ),
      "Only roles created at start"
    );
    check(
      signups.every((s) =>
        roles.every(
          (t) =>
            !f.memberMap.get(s.discordUserId).roles.cache.has(t.discordRoleId)
        )
      ),
      "No premature team role assignments"
    );
    const started = await eventDraftService.getDraft(guild, event.id);
    check(
      started?.nextTurn && started.draft.displayMessageIds.length === 2,
      "Two public displays and a turn persisted"
    );
    check(
      started.draft.orderedTeamIds[0] === teams[3].id,
      "Explicit reverse order"
    );
    const published = JSON.stringify(f.payloads);
    check(
      published.includes("Public4") &&
        !published.includes("LEGACYSECRET") &&
        !published.includes("HIDDEN_ANSWER"),
      "Only acknowledged selected answers public"
    );
    let picks = 0;
    while (true) {
      const view = await eventDraftService.getDraft(guild, event.id);
      check(view, "Persisted draft exists");
      if (view.draft.status === "AWAITING_CONFIRMATION") break;
      check(
        view.nextTurn?.captainDiscordId &&
          view.eligiblePlayers.length > 0 &&
          picks < 9,
        "Valid progressing turn"
      );
      const target = view.eligiblePlayers[0];
      await handler.teamCommand.routeEventPickingMessage(
        f.message(
          view.nextTurn.captainDiscordId,
          picks % 2 === 0
            ? target.minecraftUsername
            : "<@" + target.discordUserId + ">"
        )
      );
      picks++;
      const next = await eventDraftService.getDraft(guild, event.id);
      equal(next?.draft.pickCount, picks, "Captain message persisted one pick");
      if (picks === 1) {
        handler = new CommandHandler();
        handler.loadCommands();
        registerEventDraftMessageAdapter();
        await recoverEventDraftDisplay(f.client, guild);
        equal(
          next?.draft.displayMessageIds,
          started.draft.displayMessageIds,
          "Restart reuses display IDs"
        );
      }
      if (picks === 4)
        equal(next?.draft.status, "ACTIVE", "Final player still requires pick");
    }
    equal(picks, 5, "All five non-captains manually picked");
    await command("team", "confirm");
    const confirmed = await eventTeamService.list(guild, event.id);
    check(
      confirmed.every(
        (t) =>
          t.discordRoleId && t.discordTextChannelId && t.discordVoiceChannelId
      ),
      "All twelve owned resources provisioned"
    );
    for (const t of confirmed)
      for (const m of t.memberships) {
        const signup = signups.find((s) => s.id === m.signupId)!;
        check(
          f.memberMap
            .get(signup.discordUserId)
            .roles.cache.has(t.discordRoleId),
          "Both captain types and players receive roles"
        );
      }
    const source = confirmed.find((t) =>
      t.memberships.some((m) => m.kind === "PLAYER")
    )!;
    const member = source.memberships.find((m) => m.kind === "PLAYER")!;
    const dest = confirmed.find((t) => t.id !== source.id)!;
    await command("team", "transfer", {
      team: dest.id,
      participant: member.signupId,
    });
    const signup = signups.find((s) => s.id === member.signupId)!;
    const cache = f.memberMap.get(signup.discordUserId).roles.cache;
    check(
      cache.has(source.discordRoleId) &&
        !cache.has(dest.discordRoleId) &&
        cache.has("unrelated") &&
        !!(await db.eventSignup.findUniqueOrThrow({ where: { id: signup.id } }))
          .teamRoleSyncToken,
      "Transfer saves membership but holds conflicting access without revocation"
    );
    // The organiser removes the previous role outside additive reconciliation.
    cache.delete(source.discordRoleId);
    await command("team", "sync");
    check(
      !cache.has(source.discordRoleId) &&
        cache.has(dest.discordRoleId) &&
        cache.has("unrelated"),
      "Explicit sync restores the new assignment after manual revocation"
    );
    await command(null, "roster");
    await command(null, "view");
    await command(null, "finish");
    const history = await eventTeamService.list(guild, event.id);
    equal(
      history.reduce((sum, t) => sum + t.memberships.length, 0),
      9,
      "Finished event retains assignments"
    );
    check(
      history.every(
        (t) =>
          !t.discordRoleId &&
          !t.discordTextChannelId &&
          !t.discordVoiceChannelId
      ),
      "Owned resources removed"
    );
    check(
      f.channelMap.has(f.category.id) && f.roleMap.has("unrelated"),
      "Category and unrelated role preserved"
    );
    equal(
      (await eventService.get(guild, event.id)).state,
      "FINISHED",
      "Actual finish command committed"
    );
  } finally {
    eventTeamDiscordSync.sync = old.sync;
    Channels.teamPicking = old.channel;
    TeamCommand.instance = old.team;
    setEventPickingMessageAdapter();
    GameRecoveryCoordinator.resetForTests();
    f.restore();
  }
});

test("manual event team commands recover pending cleanup without a draft", async () => {
  const guild = "manual-event-command-workflow";
  const f = createEventDraftDiscordFixture(guild);
  const old = {
    channel: Channels.teamPicking,
    team: TeamCommand.instance,
    sync: eventTeamDiscordSync.sync,
  };
  try {
    GameRecoveryCoordinator.resetForTests();
    Channels.teamPicking = f.channel;
    const sync = new EventTeamDiscordSync(db, f.create);
    eventTeamDiscordSync.sync = sync.sync.bind(sync);
    const handler = new CommandHandler();
    handler.loadCommands();
    const command = async (
      group: string | null,
      action: string,
      values: Record<string, string | number | boolean> = {}
    ) => {
      const calls = await f.slash(handler, group, action, values);
      check(f.publicResult(calls), "Manual command returned public result");
      return calls
        .filter(
          (c: { method: string }) =>
            c.method === "edit" || c.method === "follow"
        )
        .map((c: { payload: { content: string } }) => c.payload.content)
        .join("\n");
    };
    const players = await Promise.all(
      [2911, 2912, 2913, 2914].map((n) => player(n))
    );
    const event = await eventService.create(
      guild,
      players[0].discordSnowflake,
      { title: "Manual Cup", description: "Offline", terms: "Agree" }
    );
    await eventService.open(guild, event.id);
    const rows: EventSignup[] = [];
    for (const p of players) {
      rows.push(
        await eventService.signup(guild, event.id, p.discordSnowflake, {
          answers: {},
          formRevision: event.formRevision,
          acceptedTerms: true,
        })
      );
      f.addMember(p.discordSnowflake, ["unrelated"]);
    }
    for (const name of ["Red", "Blue", "Unused"])
      await command("team", "create", { name });
    const initial = await eventTeamService.list(guild, event.id);
    const red = initial.find((t) => t.name === "Red")!;
    const blue = initial.find((t) => t.name === "Blue")!;
    await command("team", "delete", {
      team: initial.find((t) => t.name === "Unused")!.id,
    });
    await command("team", "edit", {
      team: red.id,
      name: "Crimson",
      capacity: 4,
    });
    await command("team", "captain", {
      team: red.id,
      participant: rows[0].id,
      playing: true,
    });
    await command("team", "captain", {
      team: blue.id,
      participant: rows[1].id,
      playing: false,
    });
    await command("team", "assign", { team: blue.id, participant: rows[2].id });
    await command("team", "assign", { team: red.id, participant: rows[3].id });
    await command("team", "remove", { participant: rows[3].id });
    await command("team", "assign", { team: red.id, participant: rows[3].id });
    const listCalls = await f.slash(handler, "team", "list", {});
    const listReply = listCalls.find(
      (c: { method: string }) => c.method === "edit"
    )?.payload;
    const fields = listReply?.embeds?.[0]?.toJSON().fields ?? [];
    check(
      fields.some(
        (field: { name: string; value: string }) =>
          field.name === "Crimson — 2/4" &&
          field.value.startsWith(`**${rows[0].minecraftUsername}**\n`)
      ),
      "Renamed team shown in captain-first embed"
    );
    check(
      listReply?.allowedMentions?.parse?.length === 0,
      "No roster mentions"
    );
    check(
      !listCalls.some(
        (c: { method: string; payload: { flags?: number } }) =>
          c.method === "defer" && c.payload?.flags === MessageFlags.Ephemeral
      ),
      "Team list is public"
    );
    equal(f.requests.length, 0, "Manual setup has no Discord resources");
    await command("team", "confirm");
    equal(
      await eventDraftService.getDraft(guild, event.id),
      null,
      "Manual confirmation does not create a draft"
    );
    const confirmed = await eventTeamService.list(guild, event.id);
    check(
      confirmed.length === 2 &&
        confirmed.every(
          (t) =>
            t.discordRoleId && t.discordTextChannelId && t.discordVoiceChannelId
        ),
      "Two manual teams provisioned"
    );
    const a = confirmed.find((t) => t.id === red.id)!;
    const b = confirmed.find((t) => t.id === blue.id)!;
    const held = await command("team", "transfer", {
      team: b.id,
      participant: rows[3].id,
    });
    const cache = f.memberMap.get(rows[3].discordUserId).roles.cache;
    equal(
      (
        await db.eventTeamMembership.findUniqueOrThrow({
          where: {
            eventId_signupId: { eventId: event.id, signupId: rows[3].id },
          },
        })
      ).teamId,
      b.id,
      "Manual transfer persisted the destination team"
    );
    check(
      held.includes("MEMBERSHIP_REVOCATION_HELD") &&
        cache.has(a.discordRoleId) &&
        !cache.has(b.discordRoleId) &&
        cache.has("unrelated") &&
        !!(
          await db.eventSignup.findUniqueOrThrow({ where: { id: rows[3].id } })
        ).teamRoleSyncToken,
      "Conflicting access is retained and pending manual review"
    );
    // Simulate the authorised organiser removing the previous role in Discord.
    cache.delete(a.discordRoleId);
    await command("team", "sync");
    check(
      !cache.has(a.discordRoleId) &&
        cache.has(b.discordRoleId) &&
        cache.has("unrelated") &&
        !(await db.eventSignup.findUniqueOrThrow({ where: { id: rows[3].id } }))
          .teamRoleSyncToken,
      "Manual transfer reconciles only after previous access is removed"
    );
    f.failDelete.add(a.discordTextChannelId);
    const finished = await command(null, "finish");
    check(finished.includes("pending"), "Finish reports pending cleanup");
    check(
      (await db.eventTeam.findUniqueOrThrow({ where: { id: a.id } }))
        .discordTextChannelId === a.discordTextChannelId,
      "Failed cleanup retains resource ID"
    );
    f.failDelete.clear();
    const retry = await command("team", "sync", { event: event.id });
    check(retry.includes("complete"), "Organiser retry completes cleanup");
    const history = await eventTeamService.list(guild, event.id);
    equal(
      history.reduce((n, t) => n + t.memberships.length, 0),
      4,
      "Manual history retained"
    );
    check(
      history.every(
        (t) =>
          !t.discordRoleId &&
          !t.discordTextChannelId &&
          !t.discordVoiceChannelId
      ),
      "Cleanup verified"
    );
  } finally {
    eventTeamDiscordSync.sync = old.sync;
    Channels.teamPicking = old.channel;
    TeamCommand.instance = old.team;
    GameRecoveryCoordinator.resetForTests();
    f.restore();
  }
});
