import { Collection, InteractionType } from "discord.js";
import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import EventCommand from "../../src/commands/EventCommand";
import { eventService } from "../../src/logic/EventService";
import { ConfigManager } from "../../src/ConfigManager";
import { PermissionsUtil } from "../../src/util/PermissionsUtil";

test("event remind scans current event history and pings only unfinished applicants", async () => {
  const oldGet = eventService.get;
  const oldRoster = eventService.roster;
  const oldConfig = ConfigManager.getConfig;
  const oldAuth = PermissionsUtil.isUserAuthorised;
  const event = {
    id: "event",
    state: "OPEN",
    openedAt: new Date(100),
    title: "Winter Blitz @everyone",
  };
  const message = (id: number, user: string, overrides = {}) => ({
    id: String(id),
    author: { id: "bot" },
    createdTimestamp: id,
    content: "Complete your private form to sign up.",
    interactionMetadata: {
      type: InteractionType.ApplicationCommand,
      user: { id: user },
    },
    ...overrides,
  });
  const page1 = [
    ...Array.from({ length: 93 }, (_, n) =>
      message(300 - n, "irrelevant", { content: "Other message" })
    ),
    message(207, "confirmed"),
    message(206, "reserve"),
    message(205, "withdrawn"),
    message(204, "unfinished"),
    message(203, "unfinished"),
    message(202, "spoof", { author: { id: "other-bot" } }),
    message(201, "editing", {
      content:
        "Application editing opened. Check your private form to continue.",
    }),
  ];
  const page2 = [
    message(200, "legacy", {
      interactionMetadata: null,
      interaction: {
        type: InteractionType.ApplicationCommand,
        commandName: "sign up",
        user: { id: "legacy" },
      },
    }),
    message(199, "wrong-command", {
      interaction: {
        type: InteractionType.ApplicationCommand,
        commandName: "sign edit",
        user: { id: "wrong-command" },
      },
    }),
    message(198, "unknown", { interactionMetadata: null }),
    message(197, "button", {
      interactionMetadata: {
        type: InteractionType.MessageComponent,
        user: { id: "button" },
      },
    }),
    message(99, "previous-event"),
  ];
  const fetches: any[] = [];
  const sent: any[] = [];
  const replies: any[] = [];
  const channel = {
    id: "signups",
    isTextBased: () => true,
    isSendable: () => true,
    permissionsFor: () => ({ has: () => true }),
    messages: {
      fetch: async (options: any) => {
        fetches.push(options);
        return new Collection(
          (options.before ? page2 : page1).map((m) => [m.id, m])
        );
      },
    },
    send: async (payload: any) => sent.push(payload),
  };
  const interaction = {
    guildId: "guild",
    guild: {
      channels: {
        fetch: async (id: string) => {
          assertEqual(id, "signups", "Only configured signup channel scanned");
          return channel;
        },
      },
    },
    client: { user: { id: "bot" } },
    options: { getSubcommand: () => "remind", getSubcommandGroup: () => null },
    deferReply: async () => {},
    editReply: async (payload: any) => replies.push(payload),
    followUp: async (payload: any) => replies.push(payload),
  };
  try {
    ConfigManager.getConfig = () =>
      ({ channels: { eventSignUps: "signups" } }) as any;
    PermissionsUtil.isUserAuthorised = async () => true;
    eventService.get = async () => event as any;
    eventService.roster = async () =>
      [
        { discordUserId: "confirmed", status: "CONFIRMED" },
        { discordUserId: "reserve", status: "RESERVE" },
        { discordUserId: "withdrawn", status: "WITHDRAWN" },
      ] as any;

    const command = new EventCommand();
    await command.execute(interaction as any);
    assertEqual(fetches.length, 2, "Scans older pages until event opening");
    assertEqual(fetches[1].before, "201", "Uses oldest message as cursor");
    assertEqual(sent.length, 1, "One grouped reminder");
    assertEqual(
      sent[0].allowedMentions.users.join(","),
      "unfinished,legacy",
      "Only distinct unsubmitted current event applicants are pinged"
    );
    assertEqual(sent[0].allowedMentions.parse.length, 0, "No broad pings");
    assert(sent[0].content.includes("/sign up"), "Explains how to restart");
    assertEqual(
      sent[0].components[0].toJSON().components[0].custom_id,
      "ux:sign:up:event",
      "Reminder includes a signup action bound to the scanned event"
    );
    assert(replies[0].content.includes("2 players"), "Reports reminder count");

    sent.length = 0;
    replies.length = 0;
    eventService.roster = async () =>
      ["unfinished", "legacy", "confirmed", "reserve", "withdrawn"].map(
        (discordUserId) => ({ discordUserId })
      ) as any;
    await command.execute(interaction as any);
    assertEqual(sent.length, 0, "No message when everyone has submitted");
    assert(
      replies[0].content.includes("No unfinished"),
      "Reports empty result"
    );

    event.state = "FINISHED";
    await command.execute(interaction as any);
    assertEqual(sent.length, 0, "Finished event cannot send reminders");

    PermissionsUtil.isUserAuthorised = async () => false;
    const fetchCount = fetches.length;
    await command.execute(interaction as any);
    assertEqual(
      fetches.length,
      fetchCount,
      "Non-organiser cannot scan history"
    );
  } finally {
    eventService.get = oldGet;
    eventService.roster = oldRoster;
    ConfigManager.getConfig = oldConfig;
    PermissionsUtil.isUserAuthorised = oldAuth;
  }
});
