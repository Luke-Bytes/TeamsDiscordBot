import { GuildMember, GuildMemberRoleManager } from "discord.js";
import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import { createChatInputInteraction, FakeGuild } from "../framework/mocks";
import { Channels } from "../../src/Channels";
import { ConfigManager } from "../../src/ConfigManager";
import TeamCommand from "../../src/commands/TeamCommand";
import { GameInstance } from "../../src/database/GameInstance";
import { GameRecoveryCoordinator } from "../../src/logic/ActiveGameRecovery";
import {
  eventDraftService,
  EventDraftView,
  StartEventDraft,
} from "../../src/logic/EventDraftService";
import {
  EVENT_DRAFT_MESSAGE_MARKER,
  isEventDraftMessage,
  normalPickingBlockReason,
  normalPickingCleanupChannels,
  setEventPickingMessageAdapter,
} from "../../src/logic/EventPickingOwnership";
import { parseTeams } from "../../src/logic/DiscordGameRecovery";

// The ordinary game offline suites previously had no event database dependency.
// Stub only the singleton ownership read; the event domain tests use actual
// EventDraftService instances with their own transactional database fixtures.
eventDraftService.getActiveDraftByGuild = async () => null;

async function fixture(
  run: (f: {
    team: TeamCommand;
    guild: any;
    game: GameInstance;
    notices: string[];
    setOwner: (status: string | null) => void;
  }) => Promise<void>
) {
  const oldTeam = TeamCommand.instance;
  const oldChannel = Channels.teamPicking;
  const oldFeed = Channels.gameFeed;
  const oldGet = eventDraftService.getActiveDraftByGuild;
  const oldStart = eventDraftService.startDraft;
  const game = GameInstance.getInstance();
  GameRecoveryCoordinator.resetForTests();
  game.reset();
  game.announced = true;
  const team = new TeamCommand();
  const guild = new FakeGuild() as any;
  const notices: string[] = [];
  Channels.teamPicking = { id: "picking", guild } as any;
  Channels.gameFeed = {
    guild,
    isSendable: () => true,
    isTextBased: () => true,
    send: async (value: any) => {
      notices.push(typeof value === "string" ? value : value.content);
    },
  } as any;
  let owner: EventDraftView | null = null;
  const setOwner = (status: string | null) => {
    owner = status
      ? ({
          draft: { status, runId: "run", pickingChannelId: "picking" },
        } as EventDraftView)
      : null;
  };
  eventDraftService.getActiveDraftByGuild = async () => owner;
  eventDraftService.startDraft = async (input, resolve) => {
    assertEqual(
      await resolve(input.channelId),
      guild.id,
      "Actual configured channel guild"
    );
    setOwner("ACTIVE");
    return owner!;
  };
  try {
    await run({ team, guild, game, notices, setOwner });
  } finally {
    setEventPickingMessageAdapter();
    eventDraftService.getActiveDraftByGuild = oldGet;
    eventDraftService.startDraft = oldStart;
    TeamCommand.instance = oldTeam;
    Channels.teamPicking = oldChannel;
    Channels.gameFeed = oldFeed;
    game.reset();
    GameRecoveryCoordinator.resetForTests();
  }
}

const input = (guildId: string): StartEventDraft => ({
  guildId,
  eventId: "event",
  channelId: "picking",
  format: "SNAKE",
  orderedTeamIds: ["a", "b"],
  selectedQuestionIds: [],
});

test("event ownership blocks every normal manual generation mode and automatic draft", () =>
  fixture(async ({ team, guild, game, setOwner, notices }) => {
    setOwner("ACTIVE");
    const roles = {
      cache: new Map([[ConfigManager.getConfig().roles.organiserRole, true]]),
    };
    Object.setPrototypeOf(roles, GuildMemberRoleManager.prototype);
    const member = Object.create(GuildMember.prototype);
    Object.defineProperty(member, "roles", { value: roles });
    for (const method of ["draft", "snake", "random", "elo", "balance"]) {
      const interaction = createChatInputInteraction("organiser", {
        guild,
        member,
        subcommand: "generate",
        strings: { method },
      });
      await team.execute(interaction);
      assert(
        JSON.stringify(interaction.replies).includes("Finish or cancel"),
        "Useful refusal for " + method
      );
    }
    assertEqual(
      await team.startAutomaticDraft(guild),
      false,
      "Automatic draft blocked"
    );
    assertEqual(
      await team.startAutomaticDraft(guild),
      false,
      "Repeated automatic draft blocked"
    );
    assertEqual(
      notices.filter((notice) => notice?.includes("Finish or cancel")).length,
      1,
      "One notice per game"
    );
    assert(!team.teamPickingSession, "No ordinary session created");
    assert(
      !team.isTeamPickingSessionActive(),
      "Normal session meaning unchanged"
    );
    assert(game.announced, "Game remains announced");
  }));

test("event acquisition uses roster queue and refuses a normal session", () =>
  fixture(async ({ team, guild }) => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const normal = team.runRosterOperation(async () => {
      await wait;
      team.teamPickingSession = { getState: () => "inProgress" } as any;
    });
    const event = team.startEventDraft(input(guild.id)).then(
      () => "",
      (error: Error) => error.message
    );
    release();
    await normal;
    assert((await event).includes("Friendly War"), "Queued normal start wins");
    team.teamPickingSession = undefined;
    const started = await team.startEventDraft(input(guild.id));
    assertEqual(started.draft.runId, "run", "Event claim acquired");
    assertEqual(
      await team.startAutomaticDraft(guild),
      false,
      "Reverse order blocks normal draft"
    );
  }));

test("event ownership routes only to event adapter and protects cleanup across restart/status changes", () =>
  fixture(async ({ team, guild, setOwner }) => {
    let normal = 0;
    let event = 0;
    team.teamPickingSession = {
      getState: () => "inProgress",
      handleMessage: async () => {
        normal++;
      },
    } as any;
    const message = {
      guild,
      channelId: "picking",
      author: { bot: false },
    } as any;
    setEventPickingMessageAdapter(async () => {
      event++;
    });
    for (const status of ["ACTIVE", "AWAITING_CONFIRMATION", "INVALIDATED"]) {
      setOwner(status);
      await team.handleTeamPickingMessage(message);
      assert(
        !!(await normalPickingBlockReason(guild.id)),
        "Durable claim blocks " + status
      );
      assertEqual(
        (
          await normalPickingCleanupChannels(
            guild.id,
            ["picking", "registration"],
            "picking"
          )
        ).join(","),
        "registration",
        "Protect display"
      );
      const restarted = new TeamCommand();
      assert(
        await restarted.routeEventPickingMessage(message),
        "Restored ownership without normal session"
      );
    }
    assertEqual(normal, 0, "No event input reached normal handler");
    assertEqual(event, 6, "All event inputs dispatched");
    setOwner(null);
    await team.handleTeamPickingMessage(message);
    assertEqual(normal, 1, "Normal routing after release");
    assertEqual(
      (
        await normalPickingCleanupChannels(
          guild.id,
          ["picking", "registration"],
          "picking"
        )
      ).length,
      2,
      "Normal cleanup after release"
    );
    eventDraftService.getActiveDraftByGuild = async () => {
      throw new Error("offline");
    };
    await team.handleTeamPickingMessage(message);
    assertEqual(normal, 1, "Unknown ownership is fail closed");
    assert(
      !!(await normalPickingBlockReason(guild.id)),
      "Unavailable DB blocks new picks"
    );
    assertEqual(
      (
        await normalPickingCleanupChannels(
          guild.id,
          ["picking", "registration"],
          "picking"
        )
      ).join(","),
      "registration",
      "Other cleanup still permitted"
    );
  }));

test("scenario drafts and scenario-created previews cannot start during an event draft", () =>
  fixture(async ({ team, guild, game, setOwner }) => {
    setOwner("ACTIVE");
    game.announced = false;
    game.scenarios.configure("masked-draft");
    game.announced = true;
    game.scenarios.confirmAnnouncement();
    let reason = await team
      .runRosterOperation(() => team.startScenarioDraftUnderLock("masked"))
      .then(
        () => "",
        (error: Error) => error.message
      );
    assert(
      reason.includes("Finish or cancel"),
      "Scenario draft refused before capturing a session"
    );
    game.announced = false;
    game.scenarios.configure("partners-in-crime");
    game.announced = true;
    game.scenarios.confirmAnnouncement();
    game.scenarios.markReady();
    reason = await team
      .previewScenarioTeams(guild, {
        red: [],
        blue: [],
        undecided: [],
        method: "RANDOMISED",
      })
      .then(
        () => "",
        (error: Error) => error.message
      );
    assert(
      reason.includes("Finish or cancel"),
      "Scenario preview refused before publishing"
    );
    assert(!team.teamPickingSession, "Neither scenario starts a session");
  }));

test("persisted channel remains routed and protected after configuration changes", () =>
  fixture(async ({ team, guild, setOwner }) => {
    setOwner("ACTIVE");
    assert(
      !!(await normalPickingBlockReason(guild.id)),
      "Initial lookup restores the channel hint"
    );
    Channels.teamPicking = { id: "replacement", guild } as any;
    let picks = 0;
    setEventPickingMessageAdapter(async () => {
      picks++;
    });
    const original = {
      guild,
      channelId: "picking",
      author: { bot: false },
    } as any;
    assert(
      await team.routeEventPickingMessage(original),
      "Original persisted channel remains routed"
    );
    assertEqual(picks, 1, "Only original channel reaches adapter");
    assert(
      await team.routeEventPickingMessage({
        ...original,
        channelId: "replacement",
      }),
      "Replacement remains blocked"
    );
    assertEqual(picks, 1, "Replacement cannot pick");
    assertEqual(
      (
        await normalPickingCleanupChannels(
          guild.id,
          ["picking", "replacement", "registration"],
          "replacement"
        )
      ).join(","),
      "registration",
      "Both picking channels protected"
    );
    setOwner(null);
    assert(
      !(await team.routeEventPickingMessage(original)),
      "Released original channel no longer owns messages"
    );
  }));

test("event marker excludes normal-looking evidence from game recovery", () => {
  assert(
    isEventDraftMessage({ content: EVENT_DRAFT_MESSAGE_MARKER }),
    "Content marker"
  );
  const message = {
    embeds: [
      {
        title: "Drafting Teams",
        footer: { text: EVENT_DRAFT_MESSAGE_MARKER },
        fields: [],
      },
    ],
  } as any;
  assert(isEventDraftMessage(message), "Embed marker");
  let reason = "";
  try {
    parseTeams(message);
  } catch (error) {
    reason = String(error);
  }
  assert(
    reason.includes("not normal game evidence"),
    "Marked draft cannot be parsed"
  );
  assert(
    !isEventDraftMessage({ content: "Teams have been locked." }),
    "Normal evidence unchanged"
  );
});
