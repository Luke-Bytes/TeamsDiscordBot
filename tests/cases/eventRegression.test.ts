import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  EventService,
  eventService,
  type EventQuestion,
} from "../../src/logic/EventService";
import { EventRequestError } from "../../src/logic/EventRequestError";
import SignCommand from "../../src/commands/SignCommand";
import EventCommand from "../../src/commands/EventCommand";
import EventGameCommand from "../../src/commands/EventGameCommand";
import { MessageFlags } from "discord.js";
import { PermissionsUtil } from "../../src/util/PermissionsUtil";
import { ConfigManager } from "../../src/ConfigManager";
import {
  EVENT_DRAFT_DISCLOSURE_NOTICE,
  EVENT_DRAFT_DISCLOSURE_VERSION,
  hasCurrentEventDraftDisclosure,
} from "../../src/logic/EventDraftDisclosure";
import { eventTeamService } from "../../src/logic/EventTeamService";
import { eventDraftService } from "../../src/logic/EventDraftService";
import {
  eventTeamBulkService,
  planBulkTeam,
} from "../../src/logic/EventTeamBulkService";
import { eventTeamDiscordSync } from "../../src/logic/EventTeamDiscordSync";

test("event and sign command builders serialize within Discord option limits", () => {
  function inspect(
    options: readonly {
      name: string;
      type?: number;
      required?: boolean;
      options?: readonly unknown[];
    }[]
  ) {
    assert(options.length <= 25, "Discord allows at most 25 options per level");
    assertEqual(
      new Set(options.map((option) => option.name)).size,
      options.length,
      "Sibling names must be unique"
    );
    let optionalSeen = false;
    for (const option of options) {
      assert(option.name.length <= 32, "Discord option name length");
      if (option.type !== 1 && option.type !== 2) {
        assert(
          !option.required || !optionalSeen,
          `Required ${option.name} must precede optional options`
        );
        if (!option.required) optionalSeen = true;
      }
      if (option.options)
        inspect(option.options as Parameters<typeof inspect>[0]);
    }
  }
  const event = new EventCommand().data.toJSON();
  const sign = new SignCommand().data.toJSON();
  assertEqual(event.name, "event", "Event command name");
  assertEqual(sign.name, "sign", "Sign command name");
  inspect(event.options ?? []);
  inspect(new EventGameCommand().data.toJSON().options ?? []);
  inspect(sign.options ?? []);
});

test("private event management browses all events and rejects stale or foreign confirmations", async () => {
  const old = {
    list: eventService.list,
    get: eventService.get,
    roster: eventService.roster,
    teams: eventTeamService.list,
    draft: eventDraftService.getDraft,
    preview: eventTeamBulkService.preview,
    confirm: eventTeamBulkService.confirm,
    close: eventService.close,
    auth: PermissionsUtil.isUserAuthorised,
    role: PermissionsUtil.hasRole,
  };
  const events = Array.from({ length: 26 }, (_, index) => ({
    id: `event-${index}`,
    guildId: "guild",
    title: `Event ${index}`,
    state: "OPEN",
    revision: 3,
    formRevision: 1,
    questions: [] as EventQuestion[],
    description: "Description",
    terms: "Terms",
    capacity: null,
    startsAt: null,
    signupDeadline: null,
    openedAt: new Date(),
  }));
  const selected = events[25];
  const attempted: Array<{ id: string; revision?: number }> = [];
  let permitted = true;
  PermissionsUtil.isUserAuthorised = async () => true;
  PermissionsUtil.hasRole = () => permitted;
  eventService.list = async () => events as any;
  eventService.get = async (_guild, id) => {
    if (!id) throw new Error("The panel must use an explicit event ID");
    const event = events.find((event) => event.id === id);
    return event ? ({ ...event } as any) : null;
  };
  eventService.roster = async () => [];
  eventTeamService.list = async () => [];
  eventService.close = async (_guild, id, revision) => {
    attempted.push({ id, revision });
    throw new EventRequestError(
      "The event changed. Refresh before changing registration."
    );
  };
  const command = new EventCommand();
  function interaction(
    kind: "slash" | "button" | "select",
    customId?: string,
    value?: string,
    user = "organiser",
    channelId = "admin"
  ) {
    const calls: Record<string, any> = {};
    const i: any = {
      guildId: "guild",
      channelId,
      user: { id: user },
      member: {},
      guild: { id: "guild", members: { fetch: async () => ({}) } },
      client: {},
      customId,
      values: [value],
      options: {
        getSubcommand: () => "manage",
        getSubcommandGroup: () => null,
        getString: () => null,
      },
      isButton: () => kind === "button",
      isStringSelectMenu: () => kind === "select",
      isModalSubmit: () => false,
      deferReply: async (payload: any) => {
        i.deferred = true;
        calls.deferReply = payload;
      },
      deferUpdate: async () => {
        i.deferred = true;
        calls.deferUpdate = true;
      },
      editReply: async (payload: any) => {
        calls.editReply = payload;
        if (i.failEdit)
          throw Object.assign(new Error("Synthetic delivery failure"), {
            code: 10062,
          });
      },
      followUp: async (payload: any) => {
        calls.followUp = payload;
        (calls.followUps ??= []).push(payload);
        if (i.failFollowUp-- > 0)
          throw new Error("Synthetic continuation failure");
      },
      reply: async (payload: any) => {
        calls.reply = payload;
      },
    };
    return { i, calls };
  }
  function control(payload: any, action: string): string {
    const match = payload.components
      .flatMap((row: any) => row.toJSON().components)
      .find((component: any) =>
        component.custom_id.startsWith(`ux:ev:${action}:`)
      );
    if (!match) throw new Error(`Missing control: ${action}`);
    return match.custom_id;
  }
  try {
    const slash = interaction("slash");
    await command.execute(slash.i);
    assertEqual(
      slash.calls.deferReply.flags,
      MessageFlags.Ephemeral,
      "Manager is private"
    );
    const next = control(slash.calls.editReply, "next");
    const page = interaction("button", next);
    await command.handleButtonPress(page.i);
    const options =
      page.calls.editReply.components[0].toJSON().components[0].options;
    assertEqual(options.length, 6, "Older events remain selectable");
    assert(
      options.some((option: any) => option.value === selected.id),
      "Stable event ID is used"
    );
    const select = interaction(
      "select",
      control(page.calls.editReply, "event"),
      selected.id
    );
    await command.handleSelectMenu(select.i);
    assertEqual(
      select.calls.editReply.embeds[0].toJSON().title,
      selected.title,
      "Exact event shown"
    );
    const close = interaction(
      "select",
      control(select.calls.editReply, "action"),
      "close"
    );
    await command.handleSelectMenu(close.i);
    assert(
      close.calls.editReply.content.includes(selected.title),
      "Confirmation advertises exact event"
    );
    const confirm = control(close.calls.editReply, "confirm");
    const foreign = interaction("button", confirm, undefined, "intruder");
    await command.handleButtonPress(foreign.i);
    assert(
      foreign.calls.reply?.flags,
      "Foreign confirmation gets private rejection"
    );
    const wrongChannel = interaction(
      "button",
      confirm,
      undefined,
      "organiser",
      "other"
    );
    await command.handleButtonPress(wrongChannel.i);
    assert(wrongChannel.calls.reply?.flags, "Wrong channel rejected");
    permitted = false;
    await command.handleButtonPress(interaction("button", confirm).i);
    assertEqual(attempted.length, 0, "Revoked permission cannot mutate");
    permitted = true;
    selected.revision++;
    const stale = interaction("button", confirm);
    await command.handleButtonPress(stale.i);
    assertEqual(attempted.length, 1, "Exact confirmation invoked once");
    assertEqual(
      attempted[0].id,
      selected.id,
      "Never resolves the current event"
    );
    assertEqual(attempted[0].revision, 3, "Uses reviewed revision");
    assert(
      stale.calls.followUp?.content.includes("event changed"),
      "Stale revision gets actionable error"
    );
    await command.handleButtonPress(interaction("button", confirm).i);
    assertEqual(
      attempted.length,
      1,
      "Confirmation consumed even on stale rejection"
    );

    const team = {
      id: "team-id",
      name: "Team One",
      playingCapacity: null,
      memberships: [],
    };
    const roster = Array.from({ length: 26 }, (_, n) => ({
      id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      minecraftUsername: `Player${n}`,
      discordUserId: String(n),
      minecraftUUID: n.toString(16).padStart(32, "0"),
      acceptedTermsAt: new Date(1),
      queuedAt: new Date(2),
      answers: { q1: `Private answer ${n}`, q2: `=PRIVATE(${n},"quoted")` },
      status: "CONFIRMED",
    }));
    selected.questions = [
      { id: "q1", label: "First question", type: "SHORT_TEXT", required: true },
      {
        id: "q2",
        label: "=Second question",
        type: "SHORT_TEXT",
        required: true,
      },
    ];
    let rosterReads = 0;
    eventService.roster = async (guildId, eventId) => {
      assertEqual(guildId, "guild", "Report reads stay in the original guild");
      assertEqual(
        eventId,
        selected.id,
        "Report reads stay on the selected event"
      );
      rosterReads++;
      return roster as any;
    };
    eventTeamService.list = async () => [team] as any;
    eventDraftService.getDraft = async () => null;
    eventTeamBulkService.preview = async (input) =>
      planBulkTeam(selected as any, team, [team], roster, [], input);
    const batches: Array<{ players: string; revision?: number }> = [];
    eventTeamBulkService.confirm = async (input, _plan, revision) => {
      batches.push({ players: input.players, revision });
      throw new EventRequestError(
        "The event changed. Review the bulk assignment again."
      );
    };
    async function openSelected() {
      const panel = interaction("slash");
      panel.i.options.getString = () => selected.id;
      await command.execute(panel.i);
      assertEqual(
        panel.calls.deferReply.flags,
        MessageFlags.Ephemeral,
        "Selected event panel stays private"
      );
      return panel;
    }
    const manager = await openSelected();
    const reportAction = control(manager.calls.editReply, "action");
    const initialReads = rosterReads;
    const wrongGuild = interaction("select", reportAction, "responses");
    wrongGuild.i.guildId = wrongGuild.i.guild.id = "another-guild";
    for (const forbidden of [
      wrongGuild,
      interaction("select", reportAction, "responses", "intruder"),
      interaction("select", reportAction, "export", "organiser", "other"),
    ]) {
      await command.handleSelectMenu(forbidden.i);
      assertEqual(
        forbidden.calls.reply.flags,
        MessageFlags.Ephemeral,
        "Foreign report control rejected privately"
      );
    }
    assertEqual(
      rosterReads,
      initialReads,
      "Foreign controls cannot read answers"
    );
    const report = interaction("select", reportAction, "responses");
    await command.handleSelectMenu(report.i);
    assert(
      JSON.stringify(report.calls.editReply).includes("Private answer 0"),
      "First question displayed"
    );
    const question = interaction(
      "select",
      control(report.calls.editReply, "response-question"),
      "2"
    );
    await command.handleSelectMenu(question.i);
    assert(
      JSON.stringify(question.calls.editReply).includes("PRIVATE(0"),
      "Second question displayed"
    );
    const seen = new Set<string>();
    let current = question;
    for (let page = 0; page < 5; page++) {
      const embed = current.calls.editReply.embeds[0].toJSON();
      assert(
        embed.description.includes(selected.title),
        "Question pagination retains event context"
      );
      for (const field of embed.fields) seen.add(field.name);
      if (page < 4) {
        current = interaction(
          "button",
          control(current.calls.editReply, "next")
        );
        await command.handleButtonPress(current.i);
      }
    }
    assertEqual(
      seen.size,
      roster.length,
      "Every applicant appears across response pages"
    );
    const back = interaction(
      "button",
      control(current.calls.editReply, "back")
    );
    await command.handleButtonPress(back.i);
    const exportAction = control(back.calls.editReply, "action");
    const exportReport = interaction("select", exportAction, "export");
    await command.handleSelectMenu(exportReport.i);
    const csv =
      exportReport.calls.editReply.files[0].attachment.toString("utf8");
    assertEqual(
      csv.split("\r\n").length,
      roster.length + 1,
      "CSV retains every application"
    );
    assert(
      csv.includes("'=Second question") && csv.includes("'=PRIVATE(25,"),
      "CSV neutralises formulas"
    );
    assert(!exportReport.calls.followUp, "CSV delivery never uses a follow-up");
    const reportAgain = interaction(
      "select",
      control(exportReport.calls.editReply, "action"),
      "responses"
    );
    await command.handleSelectMenu(reportAgain.i);
    assertEqual(
      reportAgain.calls.editReply.attachments.length,
      0,
      "Reopening report removes previous attachment"
    );
    const failureManager = await openSelected();
    const failed = interaction(
      "select",
      control(failureManager.calls.editReply, "action"),
      "export"
    );
    failed.i.failEdit = true;
    failed.i.failFollowUp = 1;
    await command.handleSelectMenu(failed.i);
    assertEqual(
      failed.calls.followUps.length,
      2,
      "Failed attachment and continuation produce recovery attempts"
    );
    for (const response of failed.calls.followUps) {
      assertEqual(
        response.flags,
        MessageFlags.Ephemeral,
        "Recovery remains private"
      );
      assert(
        !response.files && !JSON.stringify(response).includes("PRIVATE("),
        "Recovery never copies attachment or answers"
      );
    }
    function assertPrivateRecovery(calls: Record<string, any>) {
      const responses = [calls.reply, ...(calls.followUps ?? [])].filter(
        Boolean
      );
      assert(
        responses.length > 0,
        "Private recovery or rejection is attempted"
      );
      for (const response of responses) {
        assertEqual(
          response.flags,
          MessageFlags.Ephemeral,
          "All recovery responses are private"
        );
        assert(
          !response.files &&
            !response.embeds &&
            !/Private answer|PRIVATE\(|SYNTHETIC_REPORT_DIAGNOSTIC/.test(
              JSON.stringify(response)
            ),
          "Recovery excludes sensitive answers, diagnostics and attachments"
        );
      }
    }
    for (const [id, value] of [
      [reportAction, "responses"],
      [exportAction, "export"],
    ]) {
      const replay = interaction("select", id, value);
      const before = rosterReads;
      await command.handleSelectMenu(replay.i);
      assertEqual(
        rosterReads,
        before,
        "Replayed report and export controls cannot retrieve data"
      );
      assertPrivateRecovery(replay.calls);
    }
    const initialReportFailure = await openSelected();
    const failedReport = interaction(
      "select",
      control(initialReportFailure.calls.editReply, "action"),
      "responses"
    );
    failedReport.i.failEdit = true;
    await command.handleSelectMenu(failedReport.i);
    assert(
      failedReport.calls.deferUpdate &&
        JSON.stringify(failedReport.calls.editReply).includes(
          "Private answer 0"
        ),
      "Initial private report delivery attempted after private panel acknowledgement"
    );
    assertPrivateRecovery(failedReport.calls);

    const freshReport = await openSelected();
    const firstPage = interaction(
      "select",
      control(freshReport.calls.editReply, "action"),
      "responses"
    );
    await command.handleSelectMenu(firstPage.i);
    const failedNavigation = interaction(
      "button",
      control(firstPage.calls.editReply, "next")
    );
    failedNavigation.i.failEdit = true;
    await command.handleButtonPress(failedNavigation.i);
    assert(
      failedNavigation.calls.deferUpdate &&
        failedNavigation.calls.editReply.embeds.length > 0,
      "Page navigation attempts the private panel edit"
    );
    assertPrivateRecovery(failedNavigation.calls);

    for (const kind of [
      "expired-interaction",
      "expired-session",
      "stale-event",
      "diagnostic",
    ] as const) {
      const panel = await openSelected();
      const request = interaction(
        "select",
        control(panel.calls.editReply, "action"),
        kind === "diagnostic" ? "export" : "responses"
      );
      const before = rosterReads;
      const savedGet = eventService.get;
      const savedRoster = eventService.roster;
      const savedNow = Date.now;
      try {
        if (kind === "expired-interaction")
          request.i.deferUpdate = async () => {
            throw Object.assign(
              new Error("Synthetic acknowledgement failure"),
              { code: 10062 }
            );
          };
        if (kind === "expired-session") {
          const expiredAt = Date.now() + 16 * 60_000;
          Date.now = () => expiredAt;
        }
        if (kind === "stale-event")
          eventService.get = async () => {
            throw new EventRequestError("Event not found in this server.");
          };
        if (kind === "diagnostic")
          eventService.roster = async () => {
            throw new Error("SYNTHETIC_REPORT_DIAGNOSTIC");
          };
        await command.handleSelectMenu(request.i);
        assertEqual(
          rosterReads,
          before,
          kind + " cannot return sensitive rows"
        );
        assert(
          !request.calls.editReply,
          "No sensitive report edit after " + kind
        );
        assertPrivateRecovery(request.calls);
      } finally {
        Date.now = savedNow;
        eventService.get = savedGet;
        eventService.roster = savedRoster;
      }
    }
    const revokedManager = await openSelected();
    const revoked = interaction(
      "select",
      control(revokedManager.calls.editReply, "action"),
      "responses"
    );
    revoked.i.guild.members.fetch = async () => {
      permitted = false;
      return {};
    };
    const beforeRevoked = rosterReads;
    await command.handleSelectMenu(revoked.i);
    permitted = true;
    assertEqual(
      rosterReads,
      beforeRevoked,
      "Permission loss after defer prevents sensitive lookup"
    );
    assertEqual(
      revoked.calls.followUp.flags,
      MessageFlags.Ephemeral,
      "Revocation reported privately"
    );
    const reopen = await openSelected();
    const teams = interaction(
      "select",
      control(reopen.calls.editReply, "action"),
      "teams"
    );
    await command.handleSelectMenu(teams.i);
    const teamChoice = interaction(
      "select",
      control(teams.calls.editReply, "team-select"),
      team.id
    );
    await command.handleSelectMenu(teamChoice.i);
    const assign = interaction(
      "select",
      control(teamChoice.calls.editReply, "team-action"),
      "assign"
    );
    await command.handleSelectMenu(assign.i);
    const first = interaction(
      "select",
      control(assign.calls.editReply, "team-player"),
      roster[0].id
    );
    await command.handleSelectMenu(first.i);
    const nextPlayers = interaction(
      "button",
      control(first.calls.editReply, "team-next")
    );
    await command.handleButtonPress(nextPlayers.i);
    const second = interaction(
      "select",
      control(nextPlayers.calls.editReply, "team-player"),
      roster[25].id
    );
    await command.handleSelectMenu(second.i);
    const review = interaction(
      "button",
      control(second.calls.editReply, "team-review")
    );
    await command.handleButtonPress(review.i);
    assert(
      review.calls.editReply.embeds[0].toJSON().description.includes("Player0"),
      "First page selection retained"
    );
    assert(
      review.calls.editReply.embeds[0]
        .toJSON()
        .description.includes("Player25"),
      "Second page selection retained"
    );
    const commit = control(review.calls.editReply, "team-confirm");
    await command.handleButtonPress(
      interaction("button", commit, undefined, "intruder").i
    );
    assertEqual(
      batches.length,
      0,
      "Foreign confirmation cannot commit a team batch"
    );
    await command.handleButtonPress(interaction("button", commit).i);
    await command.handleButtonPress(interaction("button", commit).i);
    assertEqual(batches.length, 1, "Bulk confirmation is single use");
    assertEqual(
      batches[0].players,
      [roster[0].id, roster[25].id].join(" "),
      "Exact stable signup IDs committed"
    );
    assertEqual(
      batches[0].revision,
      selected.revision,
      "Team mutation carries reviewed revision"
    );
  } finally {
    eventService.list = old.list;
    eventService.get = old.get;
    eventService.roster = old.roster;
    eventTeamService.list = old.teams;
    eventDraftService.getDraft = old.draft;
    eventTeamBulkService.preview = old.preview;
    eventTeamBulkService.confirm = old.confirm;
    eventService.close = old.close;
    PermissionsUtil.isUserAuthorised = old.auth;
    PermissionsUtil.hasRole = old.role;
  }
});

async function verifyClosedEventLifecycle(capacity: number | null) {
  const event: any = {
    id: "event",
    guildId: "guild",
    state: "CLOSED",
    revision: 0,
    capacity,
    openedAt: new Date(0),
    terms: "Original terms",
    signupDeadline: new Date(0),
  };
  const rows: any[] = [
    {
      id: "confirmed",
      discordUserId: "confirmed",
      status: "CONFIRMED",
      queuedAt: new Date(1),
      updatedAt: new Date(100),
    },
    {
      id: "later",
      discordUserId: "later",
      status: "RESERVE",
      queuedAt: new Date(3),
    },
    {
      id: "first",
      discordUserId: "first",
      status: "RESERVE",
      queuedAt: new Date(2),
    },
    {
      id: "second-confirmed",
      discordUserId: "second-confirmed",
      status: "CONFIRMED",
      queuedAt: new Date(0),
    },
  ];
  let conflict = false;
  let conflictsRetried = 0;
  const db: any = {
    standaloneEvent: {
      findFirst: async ({ where }: any) =>
        where.id === event.id && where.guildId === event.guildId
          ? { ...event }
          : null,
      updateMany: async ({ where }: any) => {
        if (conflict) {
          conflict = false;
          conflictsRetried++;
          throw Object.assign(new Error("Write conflict"), { code: "P2034" });
        }
        if (where.id !== event.id || where.revision !== event.revision)
          return { count: 0 };
        event.revision++;
        return { count: 1 };
      },
      update: async ({ data }: any) => Object.assign(event, data),
    },
    eventGuildState: { findUnique: async () => ({ currentEventId: "event" }) },
    eventDraft: { findUnique: async () => null },
    eventTeam: { count: async () => 0 },
    eventGame: { count: async () => 0, findMany: async () => [] },
    eventTeamMembership: {
      deleteMany: async () => ({ count: 0 }),
      findUnique: async () => ({
        team: {
          eventId: "event",
          discordTextChannelId: "team-chat",
          deletedAt: null,
        },
      }),
      findMany: async () => [],
    },
    eventSignup: {
      findFirst: async () => rows.find((r) => r.status === "RESERVE"),
      findUnique: async ({ where }: any) =>
        rows.find(
          (r) => r.discordUserId === where.eventId_discordUserId.discordUserId
        ),
      count: async () => rows.filter((r) => r.status === "CONFIRMED").length,
      findMany: async ({ where }: any) =>
        rows
          .filter((r) => r.status === where.status)
          .sort((a, b) => a.queuedAt - b.queuedAt),
      update: async ({ where, data }: any) =>
        Object.assign(
          rows.find((r) => r.id === where.id),
          data
        ),
      updateMany: async ({ where, data }: any) => {
        const matching = rows.filter(
          (r) => !where.id || where.id.in.includes(r.id)
        );
        matching.forEach((r) => Object.assign(r, data));
        return { count: matching.length };
      },
    },
    $transaction: async (run: any) => {
      const before = { ...event };
      const beforeRows = rows.map((row) => ({ ...row }));
      try {
        return await run(db);
      } catch (error) {
        Object.assign(event, before);
        rows.splice(0, rows.length, ...beforeRows);
        throw error;
      }
    },
  };
  const service = new EventService(db);
  for (const [run, message] of [
    [
      () => service.update("guild", "event", { capacity: 1 }),
      "below the confirmed count",
    ],
    [
      () => service.update("guild", "event", { terms: "Changed" }),
      "Terms are frozen",
    ],
    [() => service.get("other-guild", "event"), "Event not found"],
  ] as const) {
    let rejected = false;
    try {
      await run();
    } catch (error) {
      rejected = String(error).includes(message);
    }
    assert(rejected, message);
  }
  const metadataBefore = JSON.stringify(event);
  for (const patch of [
    { title: " " },
    { description: "x".repeat(4001) },
    { capacity: -1 },
    { capacity: 1.5 },
    { startsAt: new Date(NaN) },
    { signupDeadline: new Date(NaN) },
  ]) {
    let rejected = false;
    try {
      await service.update("guild", "event", patch);
    } catch (error) {
      rejected = error instanceof EventRequestError;
    }
    assert(rejected, "Invalid metadata update rejected");
    assertEqual(
      JSON.stringify(event),
      metadataBefore,
      "Invalid metadata cannot change persisted event"
    );
  }
  assertEqual(
    event.capacity,
    capacity,
    "Rejected capacity edit leaves metadata intact"
  );
  assertEqual(
    event.terms,
    "Original terms",
    "Rejected terms edit leaves metadata intact"
  );
  await service.reconcile("guild");
  assertEqual(
    rows.filter((row) => row.status === "RESERVE").length,
    2,
    "Idle reconciliation does not drain the closed queue"
  );
  for (const expected of [
    { signupId: "other-signup", updatedAt: new Date(100) },
    { signupId: "confirmed", updatedAt: new Date(99) },
  ]) {
    let rejected = false;
    try {
      await service.withdraw("guild", "event", "confirmed", expected);
    } catch {
      rejected = true;
    }
    assert(rejected, "Stale or different signup confirmation is rejected");
    assertEqual(
      rows[0].status,
      "CONFIRMED",
      "Rejected confirmation cannot withdraw"
    );
  }
  const withdrawn = await service.withdraw("guild", "event", "confirmed", {
    signupId: "confirmed",
    updatedAt: new Date(100),
  });
  assertEqual(
    withdrawn.withdrawnTeam,
    "team-chat",
    "Team chat captured before membership removal"
  );
  assertEqual(rows[0].status, "WITHDRAWN", "withdrawal preserved");
  assertEqual(
    rows[2].status,
    "CONFIRMED",
    "oldest reserve promoted despite closure and deadline"
  );
  assertEqual(
    rows[1].status,
    "RESERVE",
    "later reserve retains queue position"
  );
  assert(
    rows[2].roleSyncPending && !rows[2].promotionPending,
    "promotion queues only role work"
  );
  assert(
    typeof rows[0].roleSyncToken === "string",
    "withdrawal queues a versioned role operation"
  );
  assert(
    typeof rows[2].roleSyncToken === "string" && !rows[2].promotionToken,
    "promotion queues a role version only"
  );
  const promotedVersion = rows[2].roleSyncToken;
  conflict = true;
  await service.finish("guild", "event");
  assertEqual(
    conflictsRetried,
    1,
    "Finishing retries a rolled-back write conflict"
  );
  assert(
    rows[2].roleSyncToken !== promotedVersion && !rows[2].promotionPending,
    "finish replaces in-flight role work and leaves notifications disabled"
  );
  assertEqual(
    event.state,
    "FINISHED",
    "Finish retry persists terminal lifecycle"
  );
  assertEqual(rows.length, 4, "finishing preserves historical submissions");
  assert(
    rows.every((r) => r.roleSyncPending),
    "finished event queues role cleanup"
  );
  let rejected = false;
  try {
    await service.withdraw("guild", "event", "first");
  } catch {
    rejected = true;
  }
  assert(rejected, "finished event rejects player changes");
}

test("closed event withdrawal promotes FIFO reserves; finishing retains history and prevents changes", () =>
  verifyClosedEventLifecycle(2));

test("unlimited closed event preserves its reserve queue and promotes only one confirmed withdrawal", () =>
  verifyClosedEventLifecycle(null));

test("event export is channel-visible and neutralises CSV formulas in headers and answers", async () => {
  const oldGet = eventService.get;
  const oldRoster = eventService.roster;
  const oldList = eventTeamService.list;
  const oldAuth = PermissionsUtil.isUserAuthorised;
  const calls: { method: string; payload: any }[] = [];
  try {
    PermissionsUtil.isUserAuthorised = async () => true;
    eventTeamService.list = async () => [];
    eventService.get = async () =>
      ({
        id: "event",
        guildId: "guild",
        questions: [
          { id: "q", label: "=HEADER()", type: "SHORT_TEXT", required: true },
        ],
      }) as any;
    eventService.roster = async () =>
      [
        {
          discordUserId: "user",
          minecraftUsername: "Player",
          minecraftUUID: "a".repeat(32),
          status: "RESERVE",
          acceptedTermsAt: new Date(0),
          queuedAt: new Date(0),
          answers: { q: '=HYPERLINK("bad")\nsecond line' },
        },
      ] as any;
    const interaction = {
      guildId: "guild",
      user: { id: "organiser" },
      options: {
        getSubcommand: () => "export",
        getString: () => null,
        getSubcommandGroup: () => null,
      },
      deferReply: async (payload: any) => {
        calls.push({ method: "defer", payload });
      },
      editReply: async (payload: any) => {
        calls.push({ method: "edit", payload });
      },
      reply: async (payload: any) => {
        calls.push({ method: "reply", payload });
      },
    };
    await new EventCommand().execute(interaction as any);
    assert(!calls[0]?.payload.flags, "Export must be channel-visible");
    assertEqual(calls.length, 2, "One deferred reply with an attachment");
    assertEqual(calls[1].method, "edit", "Attachment edits public reply");
    const csv = calls[1].payload.files[0].attachment.toString();
    assert(csv.includes('"\'=HEADER()"'), "Formula header neutralised");
    assert(
      csv.includes('"\'=HYPERLINK(""bad"")\nsecond line"'),
      "Formula answer and embedded quotes escaped"
    );
  } finally {
    eventService.get = oldGet;
    eventService.roster = oldRoster;
    eventTeamService.list = oldList;
    PermissionsUtil.isUserAuthorised = oldAuth;
  }
});

test("organiser event views and continuation pages are channel-visible", async () => {
  const oldGet = eventService.get;
  const oldRoster = eventService.roster;
  const oldList = eventTeamService.list;
  const oldAuth = PermissionsUtil.isUserAuthorised;
  const answer = "A".repeat(2000);
  const command = new EventCommand();
  const run = async (
    action: string,
    page = 1,
    unassigned: boolean | null = null
  ) => {
    const calls: { method: string; payload: any }[] = [];
    const interaction = {
      guildId: "guild",
      user: { id: "organiser" },
      options: {
        getSubcommand: () => action,
        getSubcommandGroup: () => null,
        getString: () => null,
        getInteger: (name: string) => (name === "page" ? page : null),
        getBoolean: (name: string) =>
          name === "unassigned" ? unassigned : null,
        getUser: () => ({ id: "user" }),
      },
      deferReply: async (payload: any) =>
        calls.push({ method: "defer", payload }),
      editReply: async (payload: any) =>
        calls.push({ method: "edit", payload }),
      followUp: async (payload: any) =>
        calls.push({ method: "followUp", payload }),
    };
    await command.execute(interaction as any);
    return calls;
  };
  try {
    PermissionsUtil.isUserAuthorised = async () => true;
    eventTeamService.list = async () => [];
    eventService.get = async () =>
      ({
        id: "event",
        title: "Cup",
        state: "OPEN",
        capacity: null,
        questions: [
          {
            id: "q",
            label: "Availability?",
            type: "LONG_TEXT",
            required: true,
          },
        ],
      }) as any;
    eventService.roster = async () =>
      [
        {
          discordUserId: "user",
          minecraftUsername: "Player",
          status: "CONFIRMED",
          acceptedTermsAt: new Date(0),
          answers: { q: answer },
        },
      ] as any;

    for (const action of ["responses", "stats", "roster", "response"]) {
      const calls = await run(action);
      assertEqual(calls[0].method, "defer", "Reply is deferred");
      assert(
        calls.every((c) => !c.payload.flags),
        `${action} output is public`
      );
      assertEqual(calls[1].method, "edit", "Result edits the public reply");
      assertEqual(
        calls[1].payload.allowedMentions.parse.length,
        0,
        "Mentions are disabled"
      );
      if (action === "responses" || action === "stats")
        assert(calls[1].payload.embeds?.length, "Result includes an embed");
      if (action === "response") {
        assert(
          calls.some((c) => c.method === "followUp"),
          "Long answers use public continuation pages"
        );
        assertEqual(
          calls
            .slice(1)
            .map((c) => c.payload.content)
            .join("")
            .split("Availability?: ")[1],
          answer,
          "Full answer is retained across pages"
        );
      }
    }

    const filtered = await run("roster", 1, true);
    assertEqual(
      filtered[1].payload.embeds[0].toJSON().description,
      "**Confirmed players without a team (1)**\n1. Player — <@user>",
      "Roster filter reaches the formatter"
    );
    assertEqual(
      filtered[1].payload.allowedMentions.parse.length,
      0,
      "Filtered roster does not ping players"
    );
    assertEqual(
      (await run("roster", 1, false))[1].payload.embeds[0].toJSON().description,
      "Player — Confirmed — <@user>",
      "Explicit false preserves full roster"
    );

    const error = await run("responses", 2);
    assert(!error[0].payload.flags, "Error acknowledgement is public");
    assert(
      error[1].payload.content.includes("Page must be"),
      "Safe validation error is visible to organisers"
    );
    assertEqual(error.length, 2, "No redundant private error follow-up");

    PermissionsUtil.isUserAuthorised = async () => false;
    assertEqual(
      (await run("responses")).length,
      0,
      "Unauthorised users receive no event data"
    );
  } finally {
    eventService.get = oldGet;
    eventService.roster = oldRoster;
    eventTeamService.list = oldList;
    PermissionsUtil.isUserAuthorised = oldAuth;
  }
});

test("private sign review explicitly accepts publication notice and private view shows own team", async () => {
  const config = ConfigManager.getConfig();
  const oldChannel = config.channels.eventSignUps;
  const oldRole = config.roles.eventParticipantRole;
  const originals = {
    get: eventService.get,
    roster: eventService.roster,
    identity: eventService.identity,
    signup: eventService.signup,
    withdraw: eventService.withdraw,
  };
  const oldList = eventTeamService.list;
  const oldSync = eventTeamDiscordSync.sync;
  const event: any = {
    id: "event",
    title: "Cup",
    terms: "Rules",
    formRevision: 1,
    state: "OPEN",
    capacity: null,
    signupDeadline: null,
    questions: [],
  };
  const row: any = {
    id: "signup",
    discordUserId: "owner",
    minecraftUsername: "Renamed",
    status: "CONFIRMED",
    answers: {},
    updatedAt: new Date(1),
  };
  let saved: any;
  let syncs = 0;
  let withdrawals = 0;
  const makeInteraction = (action: string): any => {
    const i: any = {
      guildId: "guild",
      channelId: "event-channel",
      user: { id: "owner" },
      calls: [],
      options: { getSubcommand: () => action, getString: () => null },
    };
    for (const method of [
      "reply",
      "editReply",
      "followUp",
      "deferReply",
      "update",
      "deferUpdate",
    ])
      i[method] = async (payload: any) => i.calls.push({ method, payload });
    return i;
  };
  config.channels.eventSignUps = "event-channel";
  config.roles.eventParticipantRole = "";
  eventService.get = async () => ({ ...event });
  eventService.roster = async () => [];
  eventService.identity = async () => ({
    uuid: "a".repeat(32),
    username: "Renamed",
  });
  eventService.signup = async (_guild, _event, _user, app) => {
    saved = app;
    return row;
  };
  eventService.withdraw = async () => {
    withdrawals++;
    return row;
  };
  eventTeamDiscordSync.sync = async () => {
    syncs++;
    return { complete: true } as any;
  };
  eventTeamService.list = async () =>
    [
      {
        name: "Blue",
        memberships: [{ signupId: "signup", kind: "NON_PLAYING_CAPTAIN" }],
      },
      {
        name: "Other private team",
        memberships: [{ signupId: "other", kind: "PLAYER" }],
      },
    ] as any;
  try {
    const command = new SignCommand();
    const start = makeInteraction("up");
    await command.execute(start);
    const review = start.calls.find(
      (c: any) => c.method === "followUp"
    ).payload;
    assert(
      review.content.includes(EVENT_DRAFT_DISCLOSURE_NOTICE),
      "Full notice visible in private review"
    );
    assertEqual(review.flags, MessageFlags.Ephemeral, "Review is private");
    assert(!saved, "Opening form does not grant disclosure acceptance");
    const submit = review.components
      .flatMap((r: any) => r.toJSON().components)
      .find((b: any) => b.label === "Agree & submit");
    assert(!submit.disabled, "Submission available on notice page");
    const click = makeInteraction("up");
    click.customId = submit.custom_id;
    await command.handleButtonPress(click);
    assertEqual(
      saved.draftDisclosureVersion,
      EVENT_DRAFT_DISCLOSURE_VERSION,
      "Explicit click passes current version"
    );
    assert(saved.acceptedTerms, "Terms still accepted");
    assert(
      !click.calls.some(
        (c: any) =>
          c.method === "followUp" &&
          String(c.payload?.content).includes(EVENT_DRAFT_DISCLOSURE_NOTICE)
      ),
      "Notice never appears in public submission acknowledgement"
    );

    eventService.roster = async () => [row];
    const edit = makeInteraction("edit");
    await command.execute(edit);
    const editReview = edit.calls.find(
      (c: any) => c.method === "followUp"
    ).payload;
    assert(
      editReview.content.includes(EVENT_DRAFT_DISCLOSURE_NOTICE),
      "Legacy edit displays disclosure"
    );
    const editClick = makeInteraction("edit");
    editClick.customId = editReview.components
      .flatMap((r: any) => r.toJSON().components)
      .find((b: any) => b.label === "Agree & submit").custom_id;
    await command.handleButtonPress(editClick);
    assert(
      saved.editing &&
        saved.expectedSignupUpdatedAt === row.updatedAt &&
        hasCurrentEventDraftDisclosure(saved),
      "Edit carries version and stale timestamp guard"
    );

    event.state = "FINISHED";
    const view = makeInteraction("view");
    await command.execute(view);
    const privateView = view.calls.find(
      (c: any) => c.method === "followUp"
    ).payload;
    assertEqual(
      privateView.flags,
      MessageFlags.Ephemeral,
      "Historical view remains private"
    );
    assert(
      privateView.content.includes("Blue (Non-playing captain)") &&
        privateView.content.includes("Renamed"),
      "Own historical assignment and name shown"
    );
    assert(
      !privateView.content.includes("Other private team"),
      "Other team not disclosed"
    );
    assert(
      !view.calls
        .find((c: any) => c.method === "editReply")
        .payload.content.includes("Blue"),
      "Public acknowledgement contains no team"
    );
    event.state = "OPEN";
    const withdraw = makeInteraction("withdraw");
    await command.execute(withdraw);
    assertEqual(withdrawals, 1, "Withdrawal committed");
    assertEqual(
      syncs,
      3,
      "Create, edit and withdrawal all invoke team reconciliation"
    );
    assert(
      !hasCurrentEventDraftDisclosure({}) &&
        !hasCurrentEventDraftDisclosure({ draftDisclosureVersion: null }) &&
        !hasCurrentEventDraftDisclosure({ draftDisclosureVersion: 999 }),
      "Unknown and legacy versions fail closed"
    );
  } finally {
    Object.assign(eventService, originals);
    eventTeamService.list = oldList;
    eventTeamDiscordSync.sync = oldSync;
    config.channels.eventSignUps = oldChannel;
    config.roles.eventParticipantRole = oldRole;
  }
});

test("event form requires private owner consent and rejects forms from a replaced event", async () => {
  const config = ConfigManager.getConfig();
  const channel = config.channels.eventSignUps;
  const originals = {
    get: eventService.get,
    roster: eventService.roster,
    identity: eventService.identity,
    signup: eventService.signup,
  };
  const event: any = {
    id: "event",
    title: "Cup",
    terms: "Rules",
    formRevision: 1,
    state: "OPEN",
    capacity: null,
    signupDeadline: null,
    questions: [
      { id: "q", label: "Availability?", type: "SHORT_TEXT", required: true },
    ],
  };
  let saves = 0;
  function interaction(user = "owner"): any {
    const calls: any[] = [];
    const i: any = {
      guildId: "guild",
      channelId: "event-channel",
      user: { id: user },
      calls,
      options: { getSubcommand: () => "up", getString: () => null },
    };
    for (const method of [
      "reply",
      "editReply",
      "followUp",
      "deferReply",
      "update",
    ])
      i[method] = async (payload: any) => calls.push({ method, payload });
    return i;
  }
  config.channels.eventSignUps = "event-channel";
  eventService.get = async () => ({ ...event });
  eventService.roster = async () => [];
  eventService.identity = async () => ({
    uuid: "a".repeat(32),
    username: "Player",
  });
  eventService.signup = async () => {
    saves++;
    return {} as any;
  };
  try {
    const command = new SignCommand();
    const start = interaction();
    await command.execute(start);
    assert(
      start.calls.some(
        (c: any) => c.method === "deferReply" && !c.payload?.flags
      ),
      "slash command acknowledgement is public"
    );
    const publicReply = start.calls.find(
      (c: any) => c.method === "editReply"
    ).payload;
    assert(
      !JSON.stringify(publicReply).includes("Availability?"),
      "public acknowledgement must not reveal private questions"
    );
    const page = start.calls.find(
      (c: any) => c.method === "followUp" && c.payload.flags
    ).payload;
    assert(page.components?.length, "questionnaire stays private");
    const next = page.components
      .flatMap((r: any) => r.toJSON().components)
      .find((b: any) => b.label === "Next").custom_id;
    const stolen = interaction("intruder");
    stolen.customId = next;
    await command.handleButtonPress(stolen);
    assert(
      stolen.calls.some((c: any) =>
        String(c.payload.content).includes("belongs to another user")
      ),
      "session ownership enforced"
    );
    const early = interaction();
    early.customId = next.replace("sign_next", "sign_submit");
    await command.handleButtonPress(early);
    assert(
      early.calls.some((c: any) =>
        String(c.payload.content).includes("Review all pages")
      ),
      "consent cannot bypass required answers"
    );
    // Start a fresh form so the stale-event assertion is independent of button throttling.
    const fresh = interaction();
    await command.execute(fresh);
    event.id = "future-event";
    const stale = interaction();
    const freshPage = fresh.calls.find(
      (c: any) => c.method === "followUp" && c.payload.flags
    ).payload;
    stale.customId = freshPage.components
      .flatMap((r: any) => r.toJSON().components)
      .find((b: any) => b.label === "Next").custom_id;
    await command.handleButtonPress(stale);
    assert(
      stale.calls.some((c: any) =>
        String(c.payload.content).includes("no longer active")
      ),
      "old form cannot apply to future event"
    );
    assertEqual(saves, 0, "no unauthorised or incomplete application saved");
  } finally {
    Object.assign(eventService, originals);
    config.channels.eventSignUps = channel;
  }
});
