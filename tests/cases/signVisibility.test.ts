import { APIButtonComponent, MessageFlags } from "discord.js";
import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import SignCommand from "../../src/commands/SignCommand";
import { ConfigManager } from "../../src/ConfigManager";
import { eventService } from "../../src/logic/EventService";
import { eventTeamService } from "../../src/logic/EventTeamService";
import { eventDraftService } from "../../src/logic/EventDraftService";
import { prismaClient } from "../../src/database/prismaClient";
import { eventSignupControls } from "../../src/commands/EventSignupControls";
import { EventUsernameRequired } from "../../src/logic/EventRequestError";
import { MojangAPI } from "../../src/api/MojangAPI";
import {
  EVENT_DRAFT_DISCLOSURE_NOTICE,
  EVENT_DRAFT_DISCLOSURE_VERSION,
} from "../../src/logic/EventDraftDisclosure";

test("sign-up publishes only the committed status and keeps form answers private", async () => {
  const config = ConfigManager.getConfig();
  const originalChannel = config.channels.eventSignUps;
  const originalRole = config.roles.eventParticipantRole;
  const originalGet = eventService.get;
  const originalSignup = eventService.signup;
  const originalTeams = prismaClient.eventTeam.findMany;
  const originalDraft = eventDraftService.getActiveDraftByGuild;
  config.channels.eventSignUps = "event-channel";
  config.roles.eventParticipantRole = undefined;
  const event = {
    id: "event",
    title: "Tournament",
    state: "OPEN",
    formRevision: 1,
    questions: [],
    terms: "Tournament rules",
  };
  eventService.get = async () => event as any;
  let submitted = 0;
  let teamReads = 0;
  let draftReads = 0;
  let entered!: () => void;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  eventService.signup = async () => {
    if (++submitted === 1) {
      entered();
      await gate;
    }
    return { status: "RESERVE" } as any;
  };
  try {
    // No teams or active draft yet; exercise real reconciliation without DB I/O.
    prismaClient.eventTeam.findMany = (async () => {
      teamReads++;
      return [];
    }) as any;
    eventDraftService.getActiveDraftByGuild = async () => {
      draftReads++;
      return null;
    };
    const command = new SignCommand();
    const id = "private-session";
    const session = {
      id,
      guildId: "guild",
      channelId: "event-channel",
      userId: "user",
      event,
      questions: [
        { id: "q", label: "Private detail", type: "LONG_TEXT", required: true },
      ],
      answers: { q: "sensitive private answer" },
      username: "ExampleIGN",
      index: 1,
      reviewPage: 0,
      expires: Date.now() + 60_000,
      editing: false,
      reserveApplication: false,
    };
    (command as any).sessions.set(id, session);
    const calls: Array<[string, any]> = [];
    const interaction: any = {
      customId: `sign_submit:${id}`,
      user: { id: "user" },
      guildId: "guild",
      channelId: "event-channel",
      client: {},
      deferUpdate: async () => calls.push(["deferUpdate", null]),
      editReply: async (payload: any) => calls.push(["editReply", payload]),
      followUp: async (payload: any) => calls.push(["followUp", payload]),
      reply: async (payload: any) => calls.push(["reply", payload]),
    };
    const first = command.handleButtonPress(interaction);
    try {
      await pending;
      now += 1000;
      await command.handleButtonPress(interaction);
      assertEqual(
        submitted,
        1,
        "Slow submission cannot be admitted twice after throttle expiry"
      );
      const rejection = calls.find(([action]) => action === "reply")?.[1];
      assertEqual(
        rejection?.flags,
        MessageFlags.Ephemeral,
        "Duplicate submission rejected privately"
      );
    } finally {
      release();
      await first;
    }
    assertEqual(submitted, 1, "form submits once");
    assertEqual(teamReads, 1, "team reconciliation runs after submission");
    assertEqual(draftReads, 1, "draft display recovery runs after submission");
    const saved = calls.find(([action]) => action === "editReply")?.[1];
    const publicResult = calls.find(([action]) => action === "followUp")?.[1];
    assert(
      saved?.content.includes("reserve list"),
      "private form confirms result"
    );
    assert(
      publicResult && !publicResult.flags,
      "successful signup is publicly visible"
    );
    assert(
      publicResult.content.includes("reserve list"),
      "public message includes status"
    );
    assert(
      publicResult.content.includes("user"),
      "public message identifies applicant"
    );
    assert(
      !publicResult.content.includes("sensitive private answer"),
      "answers never appear in public"
    );
    assert(
      !publicResult.content.includes("ExampleIGN"),
      "public notice does not expose account details"
    );
    const failureId = "failed-delivery";
    (command as any).sessions.set(failureId, {
      ...session,
      id: failureId,
      lastInteractionAt: undefined,
    });
    const recovery: any[] = [];
    const failure = {
      ...interaction,
      customId: `sign_submit:${failureId}`,
      deferred: true,
      editReply: async () => {
        throw new Error("Synthetic response failure");
      },
      followUp: async (payload: any) => recovery.push(payload),
    };
    await command.handleButtonPress(failure);
    assertEqual(submitted, 2, "Committed submission attempted once");
    assertEqual(
      recovery[0]?.flags,
      MessageFlags.Ephemeral,
      "Saved response failure remains private"
    );
    assert(
      recovery[0]?.content.includes("application was saved") &&
        recovery[0]?.content.includes("/sign view"),
      "Recovery describes saved state and inspection path"
    );
    await command.handleButtonPress(failure);
    assertEqual(
      submitted,
      2,
      "Failed Discord delivery cannot replay committed submission"
    );
  } finally {
    release();
    Date.now = originalNow;
    config.channels.eventSignUps = originalChannel;
    config.roles.eventParticipantRole = originalRole;
    eventService.get = originalGet;
    eventService.signup = originalSignup;
    prismaClient.eventTeam.findMany = originalTeams;
    eventDraftService.getActiveDraftByGuild = originalDraft;
  }
});

test("event-bound signup controls do not switch events and keep the application private", async () => {
  const config = ConfigManager.getConfig();
  const originalChannel = config.channels.eventSignUps;
  const originalGet = eventService.get;
  const originalRoster = eventService.roster;
  const originalList = eventTeamService.list;
  const originalIdentity = eventService.identity;
  const a = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  const b = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
  let current = a;
  let identityReads = 0;
  const rosterReads: string[] = [];
  const row = {
    id: "signup-a",
    discordUserId: "user",
    status: "CONFIRMED",
    minecraftUsername: "ExampleIGN",
    answers: { q: "private answer for A" },
    updatedAt: new Date(100),
  };
  config.channels.eventSignUps = "event-channel";
  eventService.get = async (_guild, id) =>
    ({
      id: id ?? current,
      title: (id ?? current) === a ? "Event A" : "Event B",
      state: (id ?? current) === current ? "OPEN" : "FINISHED",
      questions: [
        { id: "q", label: "Question", type: "LONG_TEXT", required: true },
      ],
    }) as any;
  eventService.roster = async (_guild, id) => {
    rosterReads.push(id ?? "current");
    return id === a ? [row as any] : [];
  };
  eventTeamService.list = async () => [];
  eventService.identity = async () => {
    identityReads++;
    throw new EventUsernameRequired();
  };
  const command = new SignCommand();
  function buttonId(component: APIButtonComponent): string {
    if (!("custom_id" in component))
      throw new Error("Expected interactive button");
    return component.custom_id;
  }
  function click(customId: string, user = "user", channelId = "event-channel") {
    const calls: Record<string, any> = {};
    const i: any = {
      customId,
      guildId: "guild",
      channelId,
      user: { id: user },
      deferReply: async (payload: any) => {
        i.deferred = true;
        calls.deferReply = payload;
      },
      editReply: async (payload: any) => {
        calls.editReply = payload;
      },
      followUp: async (payload: any) => {
        calls.followUp = payload;
      },
      reply: async (payload: any) => {
        calls.reply = payload;
      },
      update: async (payload: any) => {
        calls.update = payload;
      },
    };
    return { i, calls };
  }
  try {
    const [up, view] = eventSignupControls(a).toJSON().components;
    const viewing = click(buttonId(view));
    await command.handleButtonPress(viewing.i);
    assertEqual(
      viewing.calls.deferReply.flags,
      MessageFlags.Ephemeral,
      "Fresh view is private"
    );
    assert(
      viewing.calls.editReply.content.includes("private answer for A"),
      "Own application shown"
    );
    const withdraw =
      viewing.calls.editReply.components[0].toJSON().components[1].custom_id;
    const preview = click(withdraw);
    await command.handleButtonPress(preview.i);
    const [confirm, cancel] =
      preview.calls.editReply.components[0].toJSON().components;
    const foreign = click(confirm.custom_id, "other");
    await command.handleButtonPress(foreign.i);
    assert(
      foreign.calls.reply?.content.includes("belongs to another user"),
      "Foreign confirmation rejected"
    );
    const cancelled = click(cancel.custom_id);
    await command.handleButtonPress(cancelled.i);
    assert(
      cancelled.calls.update?.content.includes("cancelled"),
      "Owner cancels"
    );
    const replay = click(confirm.custom_id);
    await command.handleButtonPress(replay.i);
    assert(
      replay.calls.reply?.content.includes("expired"),
      "Confirmation cannot be replayed"
    );

    current = b;
    const historical = click(buttonId(view));
    await command.handleButtonPress(historical.i);
    assert(
      historical.calls.editReply.content.includes("Event A"),
      "Old control still views A"
    );
    assertEqual(
      historical.calls.editReply.components.length,
      0,
      "Historical application is read only"
    );
    const stale = click(buttonId(up));
    await command.handleButtonPress(stale.i);
    assert(
      stale.calls.editReply.content.includes("no longer accepting"),
      "Old signup rejected explicitly"
    );
    assertEqual(identityReads, 0, "Never checks identity for a finished event");
    assert(
      rosterReads.every((id) => id === a),
      "Never reads B through an A control"
    );

    const wrongChannel = click(buttonId(view), "user", "other-channel");
    await command.handleButtonPress(wrongChannel.i);
    assert(
      wrongChannel.calls.reply?.content.includes("sign-up channel"),
      "Wrong channel rejected"
    );

    const signup = click(
      buttonId(eventSignupControls(b).toJSON().components[0])
    );
    await command.handleButtonPress(signup.i);
    assertEqual(
      signup.calls.deferReply.flags,
      MessageFlags.Ephemeral,
      "New signup is private"
    );
    assert(
      signup.calls.editReply.content.includes("linked when you submit"),
      "Existing identity prompt reused"
    );
    assertEqual(identityReads, 1, "Identity checked only for B signup");
  } finally {
    config.channels.eventSignUps = originalChannel;
    eventService.get = originalGet;
    eventService.roster = originalRoster;
    eventTeamService.list = originalList;
    eventService.identity = originalIdentity;
  }
});

test("/sign view replies publicly without exposing saved answers", async () => {
  const config = ConfigManager.getConfig();
  const originalChannel = config.channels.eventSignUps;
  const originalGet = eventService.get;
  const originalRoster = eventService.roster;
  const originalList = eventTeamService.list;
  eventTeamService.list = async () => [];
  config.channels.eventSignUps = "event-channel";
  eventService.get = async () =>
    ({
      id: "event",
      title: "Tournament",
      state: "OPEN",
      questions: [
        { id: "q", label: "Private detail", type: "LONG_TEXT", required: true },
      ],
    }) as any;
  eventService.roster = async () => [
    {
      id: "signup",
      eventId: "event",
      discordUserId: "user",
      status: "CONFIRMED",
      minecraftUsername: "ExampleIGN",
      answers: { q: "sensitive private answer" },
    } as any,
  ];
  try {
    const calls: Array<[string, any]> = [];
    const interaction: any = {
      guildId: "guild",
      channelId: "event-channel",
      user: { id: "user" },
      options: { getSubcommand: () => "view" },
      deferReply: async (payload?: any) => calls.push(["deferReply", payload]),
      editReply: async (payload: any) => calls.push(["editReply", payload]),
      followUp: async (payload: any) => calls.push(["followUp", payload]),
    };
    await new SignCommand().execute(interaction);
    const acknowledgement = calls.find(([action]) => action === "deferReply");
    const publicReply = calls.find(([action]) => action === "editReply")?.[1];
    const privateReply = calls.find(([action]) => action === "followUp")?.[1];
    assert(!acknowledgement?.[1]?.flags, "initial reply is public");
    assert(
      !publicReply.content.includes("sensitive private answer"),
      "answers are not public"
    );
    assert(
      privateReply.flags,
      "saved answers are shown only in ephemeral follow-up"
    );
    assert(
      privateReply.content.includes("sensitive private answer"),
      "applicant sees saved answers"
    );
    assert(
      !privateReply.content.includes("Team:"),
      "Legacy no-team view remains unchanged"
    );
  } finally {
    config.channels.eventSignUps = originalChannel;
    eventService.get = originalGet;
    eventService.roster = originalRoster;
    eventTeamService.list = originalList;
  }
});

test("participant controls complete real identity, application, edit and withdrawal transactions", async () => {
  const config = ConfigManager.getConfig();
  const originalChannel = config.channels.eventSignUps;
  const originalRole = config.roles.eventParticipantRole;
  const originalNow = Date.now;
  let now = originalNow();
  const event: any = {
    id: "application-event",
    guildId: "application-guild",
    title: "Tournament",
    state: "OPEN",
    revision: 0,
    formRevision: 3,
    capacity: 1,
    signupDeadline: null,
    terms: "Private tournament terms",
    questions: [
      {
        id: "text",
        label: "Private question",
        type: "SHORT_TEXT",
        required: true,
      },
      {
        id: "choice",
        label: "Private choice",
        type: "SINGLE_CHOICE",
        required: true,
        options: ["Choice A", "Choice B"],
      },
    ],
  };
  const primary = "a".repeat(32);
  const second = "b".repeat(32);
  let verifiedName = "LinkedIGN";
  const players: any[] = [
    {
      id: "player-one",
      discordSnowflake: "one",
      primaryMinecraftAccount: primary,
      latestIGN: verifiedName,
      minecraftAccounts: [verifiedName],
    },
  ];
  const rows: any[] = [];
  const memberships: any[] = [];
  let current = event.id;
  let inTransaction = false;
  let applicationWrites = 0;
  let pauseRead: (() => Promise<void>) | undefined;
  const copy = <T>(value: T): T => structuredClone(value);
  const restores: (() => void)[] = [];
  function patch(target: any, key: string, replacement: any) {
    const saved = target[key];
    restores.push(() => {
      target[key] = saved;
    });
    target[key] = replacement;
  }
  function matches(row: any, where: any = {}): boolean {
    return Object.entries(where).every(([key, value]: [string, any]) => {
      if (key === "event") return matches(event, value);
      if (key === "OR") return value.some((part: any) => matches(row, part));
      if (key === "AND") return value.every((part: any) => matches(row, part));
      if (value && typeof value === "object" && !(value instanceof Date)) {
        if ("in" in value) return value.in.includes(row[key]);
        if ("equals" in value)
          return JSON.stringify(row[key]) === JSON.stringify(value.equals);
        if ("not" in value) return row[key] != null && row[key] !== value.not;
        throw new Error("Unhandled persistence predicate: " + key);
      }
      return value instanceof Date
        ? row[key]?.getTime() === value.getTime()
        : row[key] === value;
    });
  }
  const findRows = ({ where, take }: any) =>
    copy(
      rows
        .filter((row) => matches(row, where))
        .sort((a, b) => a.queuedAt - b.queuedAt)
        .slice(0, take ?? rows.length)
    );
  const updateRows = ({ where, data }: any) => {
    const found = rows.filter((row) => matches(row, where));
    found.forEach((row) => Object.assign(row, copy(data)));
    return { count: found.length };
  };
  const command = new SignCommand();
  const publicOutput: string[] = [];
  const privateOutput: string[] = [];
  const forbidden = [
    "Private question",
    "Private choice",
    "Private tournament terms",
    "Secret answer",
    "Edited secret",
    "LinkedIGN",
    "NewIGN",
    "RenamedIGN",
    "synthetic diagnostic",
  ];
  function interaction(userId: string, customId: string, input: any = {}) {
    now += 300;
    let last: any;
    let privateMessage = !customId.startsWith("ux:sign:");
    const record = (payload: any, isPrivate: boolean) => {
      last = payload;
      const serialized = JSON.stringify(payload);
      assert(
        !serialized.includes("synthetic diagnostic"),
        "Raw diagnostic never reaches Discord"
      );
      if (isPrivate) privateOutput.push(serialized);
      else {
        publicOutput.push(serialized);
        for (const secret of forbidden)
          assert(
            !serialized.includes(secret),
            "No private application content in public payload: " + secret
          );
      }
    };
    const i: any = {
      customId,
      user: { id: userId },
      guildId: input.guildId ?? event.guildId,
      channelId: input.channelId ?? "application-channel",
      client: {},
      guild: {
        channels: {
          fetch: async () => {
            throw new Error("synthetic diagnostic");
          },
        },
      },
      values: input.values ?? [],
      fields: { getTextInputValue: () => input.text ?? "" },
      deferred: false,
      replied: false,
      isFromMessage: () => true,
      deferReply: async (payload: any) => {
        i.deferred = true;
        privateMessage = !!(payload?.flags & MessageFlags.Ephemeral);
      },
      deferUpdate: async () => {
        i.deferred = true;
        privateMessage = true;
      },
      editReply: async (payload: any) => record(payload, privateMessage),
      update: async (payload: any) => {
        i.replied = true;
        record(payload, true);
      },
      reply: async (payload: any) => {
        i.replied = true;
        record(payload, !!(payload.flags & MessageFlags.Ephemeral));
      },
      followUp: async (payload: any) =>
        record(payload, !!(payload.flags & MessageFlags.Ephemeral)),
      showModal: async (payload: any) => record(payload, true),
    };
    return { i, result: () => last };
  }
  async function click(user: string, id: string, input?: any) {
    const { i, result } = interaction(user, id, input);
    await command.handleButtonPress(i);
    return result();
  }
  function control(payload: any, prefix: string) {
    const components =
      payload?.components?.flatMap((r: any) => r.toJSON().components) ?? [];
    const id = components.find((c: any) =>
      c.custom_id?.startsWith(prefix)
    )?.custom_id;
    assert(id, "Expected control " + prefix + ": " + payload?.content);
    return id;
  }
  async function modal(user: string, payload: any, text: string) {
    const { i, result } = interaction(user, payload.toJSON().custom_id, {
      text,
    });
    await command.handleModalSubmit(i);
    return result();
  }
  async function form(user: string, page: any, answer: string) {
    const answerModal = await click(user, control(page, "sign_answer:"));
    page = await modal(user, answerModal, answer);
    page = await click(user, control(page, "sign_next:"));
    const { i, result } = interaction(user, control(page, "sign_choice:"), {
      values: ["1"],
    });
    await command.handleSelectMenu(i);
    page = await click(user, control(result(), "sign_next:"));
    assert(
      page.content.includes(answer) && page.content.includes("Choice B"),
      "Review contains exact answers"
    );
    assert(
      page.content.includes(EVENT_DRAFT_DISCLOSURE_NOTICE) &&
        page.content.includes(event.terms),
      "Consent page presents current terms and disclosure"
    );
    return page;
  }
  try {
    config.channels.eventSignUps = "application-channel";
    config.roles.eventParticipantRole = undefined;
    Date.now = () => now;
    const db: any = prismaClient;
    patch(db, "$transaction", async (work: any) => {
      const before = copy({
        event,
        players,
        rows,
        memberships,
        applicationWrites,
      });
      inTransaction = true;
      try {
        return await work(db);
      } catch (error) {
        Object.assign(event, before.event);
        players.splice(0, players.length, ...before.players);
        rows.splice(0, rows.length, ...before.rows);
        memberships.splice(0, memberships.length, ...before.memberships);
        applicationWrites = before.applicationWrites;
        throw error;
      } finally {
        inTransaction = false;
      }
    });
    patch(db.standaloneEvent, "findFirst", async ({ where }: any) => {
      if (pauseRead) {
        const pause = pauseRead;
        pauseRead = undefined;
        await pause();
      }
      return matches(event, where) ? copy(event) : null;
    });
    patch(db.standaloneEvent, "findMany", async ({ where }: any) =>
      matches(event, where) ? [copy(event)] : []
    );
    patch(db.standaloneEvent, "updateMany", async ({ where }: any) => {
      if (!matches(event, where)) return { count: 0 };
      event.revision++;
      return { count: 1 };
    });
    patch(db.eventGuildState, "findUnique", async ({ where }: any) =>
      where.guildId === event.guildId ? { currentEventId: current } : null
    );
    patch(db.eventDraft, "findUnique", async () => null);
    patch(db.eventTeam, "findMany", async () => []);
    patch(db.eventTeamMembership, "findUnique", async ({ where }: any) =>
      copy(
        memberships.find((row) => matches(row, where.eventId_signupId)) ?? null
      )
    );
    patch(db.eventTeamMembership, "deleteMany", async ({ where }: any) => {
      const count = memberships.length;
      for (let index = memberships.length - 1; index >= 0; index--)
        if (matches(memberships[index], where)) memberships.splice(index, 1);
      return { count: count - memberships.length };
    });
    patch(db.eventSignup, "findMany", async (args: any) => findRows(args));
    patch(
      db.eventSignup,
      "count",
      async ({ where }: any) => rows.filter((row) => matches(row, where)).length
    );
    patch(db.eventSignup, "findUnique", async ({ where }: any) =>
      copy(
        rows.find((row) => matches(row, where.eventId_discordUserId)) ?? null
      )
    );
    patch(db.eventSignup, "updateMany", async (args: any) => updateRows(args));
    patch(db.eventSignup, "update", async ({ where, data }: any) => {
      const row = rows.find((row) => matches(row, where));
      assert(row, "Exact signup update");
      return copy(Object.assign(row, copy(data), { updatedAt: new Date(now) }));
    });
    patch(db.eventSignup, "upsert", async ({ where, create, update }: any) => {
      applicationWrites++;
      let row = rows.find((row) => matches(row, where.eventId_discordUserId));
      if (!row) {
        row = { id: "signup-" + create.discordUserId, ...copy(create) };
        rows.push(row);
      } else Object.assign(row, copy(update));
      row.updatedAt = new Date(now);
      return copy(row);
    });
    patch(db.player, "findUnique", async ({ where }: any) =>
      copy(players.find((row) => matches(row, where)) ?? null)
    );
    patch(db.player, "findMany", async ({ where }: any) =>
      copy(players.filter((row) => matches(row, where)))
    );
    patch(db.player, "findRaw", async ({ filter }: any) =>
      players
        .filter(
          (row) =>
            row.id !== filter._id?.$ne &&
            [row.primaryMinecraftAccount, ...row.minecraftAccounts].some(
              (value) =>
                new RegExp(
                  filter.$or[0].primaryMinecraftAccount.$regex,
                  "i"
                ).test(value)
            )
        )
        .map((row) => ({ _id: row.id }))
    );
    patch(db.player, "updateMany", async ({ where, data }: any) => {
      const found = players.filter((row) => matches(row, where));
      found.forEach((row) => Object.assign(row, copy(data)));
      return { count: found.length };
    });
    patch(db.player, "upsert", async ({ where, create }: any) => {
      assert(
        !players.some((row) => matches(row, where)),
        "Only unlinked player is created"
      );
      const row = { id: "player-" + create.discordSnowflake, ...copy(create) };
      players.push(row);
      return copy(row);
    });
    patch(MojangAPI, "usernameToUUID", async (name: string, fresh: boolean) => {
      assert(
        !inTransaction && fresh,
        "Provider verification outside persistence transaction"
      );
      return name === "NewIGN" ? second : primary;
    });
    patch(MojangAPI, "uuidToUsername", async (uuid: string, fresh: boolean) => {
      assert(
        !inTransaction && fresh,
        "Fresh reverse verification outside transaction"
      );
      return uuid === primary ? verifiedName : "NewIGN";
    });

    let page = await click("one", "ux:sign:up:" + event.id);
    const initialControl = control(page, "sign_answer:");
    for (const [user, options] of [
      ["intruder", {}],
      ["one", { guildId: "other" }],
      ["one", { channelId: "wrong" }],
    ] as const) {
      const rejected = await click(user, initialControl, options);
      assert(
        rejected.flags & MessageFlags.Ephemeral,
        "Foreign form rejected privately"
      );
    }
    const missing = await click("one", control(page, "sign_next:"));
    assert(
      missing.content.includes("required"),
      "Required question cannot be skipped"
    );
    page = await form("one", page, "Secret answer");
    const submit = control(page, "sign_submit:");
    assertEqual(rows.length, 0, "No persistence before consent");
    await click("one", submit);
    const first = rows[0];
    assertEqual(first.eventId, event.id, "Exact saved event");
    assertEqual(first.discordUserId, "one", "Exact saved owner");
    assertEqual(first.minecraftUUID, primary, "Original linked UUID");
    assertEqual(first.status, "CONFIRMED", "First application admitted");
    assertEqual(first.acceptedFormRevision, 3, "Exact form revision");
    assertEqual(
      first.draftDisclosureVersion,
      EVENT_DRAFT_DISCLOSURE_VERSION,
      "Disclosure version persisted"
    );
    assert(
      first.acceptedTermsAt instanceof Date,
      "Explicit consent timestamp persisted"
    );
    assertEqual(
      JSON.stringify(first.answers),
      JSON.stringify({ text: "Secret answer", choice: "Choice B" }),
      "Exact persisted answers"
    );
    const queuedAt = first.queuedAt.getTime();
    await click("one", submit);
    assertEqual(applicationWrites, 1, "Committed form cannot replay");

    const prompt = await click("two", "ux:sign:up:" + event.id);
    const ignModal = await click("two", control(prompt, "sign_ign:"));
    page = await modal("two", ignModal, "NewIGN");
    assertEqual(
      players.length,
      1,
      "Link prompt does not prematurely persist identity"
    );
    page = await form("two", page, "Secret answer two");
    await click("two", control(page, "sign_submit:"));
    assertEqual(rows[1].status, "RESERVE", "Full event admits reserve");
    assertEqual(
      players[1].primaryMinecraftAccount,
      second,
      "New verified account linked on consent"
    );
    assertEqual(rows[1].minecraftUUID, second, "Reserve bound to new UUID");

    const view = await click("one", "ux:sign:view:" + event.id);
    assert(
      view.content.includes("Secret answer") &&
        view.content.includes("LinkedIGN"),
      "Saved application privately viewable"
    );
    page = await click("one", control(view, "ux:sign:edit:"));
    await click("one", control(page, "sign_cancel:"));
    assertEqual(
      first.answers.text,
      "Secret answer",
      "Cancelled edit unchanged"
    );
    page = await click("one", "ux:sign:edit:" + event.id);
    page = await form("one", page, "Edited secret");
    verifiedName = "RenamedIGN";
    await click("one", control(page, "sign_submit:"));
    assertEqual(first.answers.text, "Edited secret", "Edit persisted");
    assertEqual(first.queuedAt.getTime(), queuedAt, "Queue position preserved");
    assertEqual(first.minecraftUUID, primary, "Edit retains UUID");
    assertEqual(players[0].latestIGN, "RenamedIGN", "Canonical IGN refreshed");
    assertEqual(first.minecraftUsername, "RenamedIGN", "Signup IGN refreshed");

    page = await click("one", "ux:sign:edit:" + event.id);
    const abandoned = control(page, "sign_answer:");
    page = await click("one", "ux:sign:edit:" + event.id);
    assert(
      (await click("one", abandoned)).content.includes("expired"),
      "Abandoned form rejected"
    );
    event.formRevision++;
    assert(
      (await click("one", control(page, "sign_answer:"))).content.includes(
        "no longer active"
      ),
      "Changed form revision rejected"
    );
    page = await click("one", "ux:sign:edit:" + event.id);
    now += 31 * 60_000;
    assert(
      (await click("one", control(page, "sign_answer:"))).content.includes(
        "expired"
      ),
      "Expired form rejected"
    );
    page = await click("one", "ux:sign:edit:" + event.id);
    current = "replacement";
    assert(
      (await click("one", control(page, "sign_answer:"))).flags &
        MessageFlags.Ephemeral,
      "Replacement cannot use original form"
    );
    current = event.id;
    page = await click("one", "ux:sign:edit:" + event.id);
    let releaseRead!: () => void;
    let enteredRead!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      enteredRead = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    pauseRead = async () => {
      enteredRead();
      await readGate;
    };
    const pendingAnswer = click("one", control(page, "sign_answer:"));
    try {
      await readStarted;
      await click("one", control(page, "sign_cancel:"));
    } finally {
      releaseRead();
    }
    assert(
      (await pendingAnswer).content.includes("no longer active"),
      "Cancelled session cannot resume after delayed read"
    );
    page = await click("one", "ux:sign:edit:" + event.id);
    page = await form("one", page, "Edited secret");
    players[0].primaryMinecraftAccount = "c".repeat(32);
    assert(
      (await click("one", control(page, "sign_submit:"))).content.includes(
        "account changed"
      ),
      "Changed linked UUID rejected"
    );
    players[0].primaryMinecraftAccount = primary;

    page = await click("one", "ux:sign:edit:" + event.id);
    page = await form("one", page, "Edited secret stale");
    const staleEdit = control(page, "sign_submit:");
    const withdrawal = await click("one", "ux:sign:withdraw:" + event.id);
    await click("one", control(withdrawal, "ux:sign:cancel:"));
    assertEqual(first.status, "CONFIRMED", "Cancelled withdrawal unchanged");
    const confirmation = await click("one", "ux:sign:withdraw:" + event.id);
    const confirmId = control(confirmation, "ux:sign:confirm:");
    assert(
      (await click("two", confirmId)).flags & MessageFlags.Ephemeral,
      "Foreign withdrawal confirmation rejected"
    );
    memberships.push({
      eventId: event.id,
      signupId: first.id,
      team: {
        eventId: event.id,
        discordTextChannelId: "team-chat",
        deletedAt: null,
      },
    });
    const withdrawn = await click("one", confirmId);
    assertEqual(first.status, "WITHDRAWN", "Withdrawal persisted");
    assertEqual(memberships.length, 0, "Team membership removed");
    assertEqual(rows[1].status, "CONFIRMED", "Reserve promoted");
    assert(
      withdrawn.content.includes("couldn't notify"),
      "Failed team notification reports committed withdrawal"
    );
    await click("one", confirmId);
    assertEqual(rows[1].status, "CONFIRMED", "Withdrawal replay has no effect");
    const rejectedEdit = await click("one", staleEdit);
    assert(
      rejectedEdit.content.includes("changed while editing"),
      "Stale edit cannot resurrect withdrawn application"
    );
    assertEqual(
      rows.find((row) => row.discordUserId === "one").status,
      "WITHDRAWN",
      "Withdrawn status persists after rejected edit"
    );
    assertEqual(
      rows.find((row) => row.discordUserId === "one").answers.text,
      "Edited secret",
      "Stale answers not committed"
    );
    assertEqual(
      applicationWrites,
      3,
      "Exactly two initial submissions and one edit"
    );
    assert(
      publicOutput.length >= 3 && privateOutput.length > 15,
      "Public acknowledgements and private forms observed"
    );
  } finally {
    for (const restore of restores.reverse()) restore();
    Date.now = originalNow;
    config.channels.eventSignUps = originalChannel;
    config.roles.eventParticipantRole = originalRole;
  }
});
