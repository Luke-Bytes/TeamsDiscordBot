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
  eventService.signup = async () => {
    submitted++;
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
    (command as any).sessions.set(id, {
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
    });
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
    await command.handleButtonPress(interaction);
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
  } finally {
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
