import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import { EventService, eventService } from "../../src/logic/EventService";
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
import { eventTeamDiscordSync } from "../../src/logic/EventTeamDiscordSync";

test("event and sign command builders serialize within Discord option limits", () => {
  function inspect(
    options: readonly { name: string; options?: readonly unknown[] }[]
  ) {
    assert(options.length <= 25, "Discord allows at most 25 options per level");
    assertEqual(
      new Set(options.map((option) => option.name)).size,
      options.length,
      "Sibling names must be unique"
    );
    for (const option of options) {
      assert(option.name.length <= 32, "Discord option name length");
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

test("closed event withdrawal promotes FIFO reserves; finishing retains history and prevents changes", async () => {
  const event: any = {
    id: "event",
    guildId: "guild",
    state: "CLOSED",
    revision: 0,
    capacity: 1,
    signupDeadline: new Date(0),
  };
  const rows: any[] = [
    {
      id: "confirmed",
      discordUserId: "confirmed",
      status: "CONFIRMED",
      queuedAt: new Date(1),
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
  ];
  let conflict = false;
  let conflictsRetried = 0;
  const db: any = {
    standaloneEvent: {
      findFirst: async () => ({ ...event }),
      updateMany: async () => {
        if (conflict) {
          conflict = false;
          conflictsRetried++;
          throw Object.assign(new Error("Write conflict"), { code: "P2034" });
        }
        return { count: 1 };
      },
      update: async ({ data }: any) => Object.assign(event, data),
    },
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
    $transaction: async (run: any) => run(db),
  };
  const service = new EventService(db);
  const withdrawn = await service.withdraw("guild", "event", "confirmed");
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
  assertEqual(rows.length, 3, "finishing preserves historical submissions");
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
});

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
