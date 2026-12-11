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
        "Public successful command: " +
          group +
          " " +
          action +
          " " +
          JSON.stringify(result)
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
      !cache.has(source.discordRoleId) &&
        cache.has(dest.discordRoleId) &&
        cache.has("unrelated"),
      "Transfer reconciles role access safely"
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
