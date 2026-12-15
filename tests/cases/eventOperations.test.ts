import {
  ChannelType,
  MessageFlags,
  PermissionFlagsBits as P,
} from "discord.js";
import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import SignCommand from "../../src/commands/SignCommand";
import EventCommand from "../../src/commands/EventCommand";
import { ConfigManager } from "../../src/ConfigManager";
import { PermissionsUtil } from "../../src/util/PermissionsUtil";
import { eventService } from "../../src/logic/EventService";
import {
  EventRequestError,
  EventUsernameRequired,
  eventRequestMessage,
} from "../../src/logic/EventRequestError";
import { eventTeamService } from "../../src/logic/EventTeamService";
import { eventTeamDiscordSync } from "../../src/logic/EventTeamDiscordSync";
import { moveEventVoice } from "../../src/logic/EventVoiceTransfers";
import { eventGameService } from "../../src/logic/EventGameService";
import {
  eventAdmissionStatus,
  eventReservePromotions,
} from "../../src/logic/EventPolicy";

const event: any = {
  id: "event",
  guildId: "guild",
  title: "Cup",
  state: "OPEN",
  questions: [],
  terms: "Rules",
  formRevision: 1,
  capacity: null,
  signupDeadline: null,
};
function interaction(action: string, user = "owner"): any {
  const calls: any[] = [];
  const i: any = {
    calls,
    guildId: "guild",
    channelId: "event-sign",
    user: { id: user },
    options: {
      getSubcommand: () => action,
      getSubcommandGroup: () => null,
      getString: () => null,
    },
    fields: { getTextInputValue: () => "NewPlayer" },
  };
  for (const method of [
    "reply",
    "editReply",
    "followUp",
    "showModal",
    "deferUpdate",
  ])
    i[method] = async (payload: any) => calls.push({ method, payload });
  i.deferReply = async (payload: any) => {
    i.deferred = true;
    calls.push({ method: "deferReply", payload });
  };
  return i;
}
function payload(i: any, method: string) {
  return i.calls.find((call: any) => call.method === method)?.payload;
}

test("unlinked event applicants receive a private IGN modal with bound ownership and can complete the form", async () => {
  const config = ConfigManager.getConfig();
  const channel = config.channels.eventSignUps;
  const originals = {
    get: eventService.get,
    roster: eventService.roster,
    identity: eventService.identity,
  };
  let current = { ...event };
  let invalid = true;
  let identities = 0;
  config.channels.eventSignUps = "event-sign";
  eventService.get = async () => current;
  eventService.roster = async () => [];
  eventService.identity = async (_user, ign) => {
    if (!ign) throw new EventUsernameRequired();
    identities++;
    if (invalid)
      throw new EventRequestError("Could not verify that Minecraft username.");
    return { username: ign, uuid: "a".repeat(32) };
  };
  try {
    const command = new SignCommand();
    const start = interaction("up");
    await command.execute(start);
    assert(
      payload(start, "editReply").content.includes("minecraft-username"),
      "Public acknowledgement provides a clear next step"
    );
    const prompt = payload(start, "followUp");
    assertEqual(prompt.flags, MessageFlags.Ephemeral, "IGN prompt is private");
    const button = prompt.components[0].toJSON().components[0].custom_id;
    const stolen = interaction("up", "intruder");
    stolen.customId = button;
    await command.handleButtonPress(stolen);
    assert(
      !payload(stolen, "showModal"),
      "Other players cannot open the prompt"
    );
    const click = interaction("up");
    click.customId = button;
    await command.handleButtonPress(click);
    const modalId = payload(click, "showModal").toJSON().custom_id;
    const invalidModal = interaction("up");
    invalidModal.customId = modalId;
    await command.handleModalSubmit(invalidModal);
    assert(
      payload(invalidModal, "editReply").content.includes("Could not verify"),
      "Invalid name returns a useful error"
    );
    invalid = false;
    const modal = interaction("up");
    modal.customId = modalId;
    await command.handleModalSubmit(modal);
    assertEqual(
      payload(modal, "deferReply").flags,
      MessageFlags.Ephemeral,
      "Form remains private"
    );
    assert(
      payload(modal, "editReply").content.includes("NewPlayer"),
      "Verified name appears in review"
    );
    assert(
      payload(modal, "editReply").components.length > 0,
      "Application review is reachable"
    );
    const duplicate = interaction("up");
    duplicate.customId = modalId;
    await command.handleModalSubmit(duplicate);
    assertEqual(
      identities,
      2,
      "Consumed prompts cannot reverify or replace the session"
    );
    const fresh = interaction("up");
    await command.execute(fresh);
    const staleClick = interaction("up");
    staleClick.customId = payload(
      fresh,
      "followUp"
    ).components[0].toJSON().components[0].custom_id;
    await command.handleButtonPress(staleClick);
    current = { ...event, id: "new-event" };
    const stale = interaction("up");
    stale.customId = payload(staleClick, "showModal").toJSON().custom_id;
    await command.handleModalSubmit(stale);
    assert(
      payload(stale, "editReply").content.includes("no longer"),
      "Prompt cannot apply to replacement event"
    );
    assertEqual(identities, 2, "Stale prompt fails before identity lookup");
  } finally {
    config.channels.eventSignUps = channel;
    Object.assign(eventService, originals);
  }
});

test("event reserves command lists only queued reserves and public validation errors stay actionable", async () => {
  const originals = { get: eventService.get, roster: eventService.roster };
  const auth = PermissionsUtil.isUserAuthorised;
  PermissionsUtil.isUserAuthorised = async () => true;
  eventService.get = async () => event;
  eventService.roster = async () =>
    [
      {
        status: "CONFIRMED",
        minecraftUsername: "Confirmed",
        discordUserId: "a",
      },
      { status: "RESERVE", minecraftUsername: "First", discordUserId: "b" },
      {
        status: "WITHDRAWN",
        minecraftUsername: "Withdrawn",
        discordUserId: "c",
      },
      { status: "RESERVE", minecraftUsername: "Second", discordUserId: "d" },
    ] as any;
  try {
    const command = new EventCommand();
    const i = interaction("reserves");
    await command.execute(i);
    const response = payload(i, "editReply");
    const description = response.embeds[0].toJSON().description;
    assert(
      description.includes("Reserves (2)") &&
        description.includes("1. First") &&
        description.includes("2. Second"),
      "FIFO reserve list"
    );
    assert(
      !description.includes("Confirmed") && !description.includes("Withdrawn"),
      "Other statuses excluded"
    );
    assertEqual(response.allowedMentions.parse.length, 0, "No reserve pings");
    eventService.roster = async () => [];
    const empty = interaction("reserves");
    await command.execute(empty);
    assert(
      payload(empty, "editReply")
        .embeds[0].toJSON()
        .description.includes("No players"),
      "Empty list is clear"
    );
    eventService.get = async () => {
      throw new EventRequestError("No current event has been opened.");
    };
    const error = interaction("reserves");
    await command.execute(error);
    assertEqual(
      payload(error, "editReply").content,
      "No current event has been opened.",
      "Public known error"
    );
    assert(!payload(error, "followUp"), "No redundant private error");
    const privateError = new Error("secret database details");
    assert(
      !eventRequestMessage(privateError).includes(privateError.message),
      "Unexpected exception details are not published"
    );
  } finally {
    PermissionsUtil.isUserAuthorised = auth;
    Object.assign(eventService, originals);
  }
});

test("withdrawal notifies the former team only after commit and reports delivery failure without undoing withdrawal", async () => {
  const config = ConfigManager.getConfig();
  const oldChannel = config.channels.eventSignUps,
    oldRole = config.roles.eventParticipantRole;
  const originals = {
    get: eventService.get,
    roster: eventService.roster,
    withdraw: eventService.withdraw,
  };
  const originalSync = eventTeamDiscordSync.sync;
  config.channels.eventSignUps = "event-sign";
  config.roles.eventParticipantRole = undefined;
  eventService.get = async () => event;
  eventService.roster = async () =>
    [
      {
        id: "row",
        discordUserId: "owner",
        status: "CONFIRMED",
        minecraftUsername: "NewPlayer",
      },
    ] as any;
  let committed = false,
    sent = 0,
    fail = false,
    reject = false;
  eventService.withdraw = async () => {
    if (reject) throw new EventRequestError("No active application.");
    committed = true;
    return { withdrawnTeam: "team-chat" } as any;
  };
  eventTeamDiscordSync.sync = async () => ({ complete: true }) as any;
  function withGuild() {
    const i = interaction("withdraw");
    i.guild = {
      channels: {
        fetch: async () => ({
          type: ChannelType.GuildText,
          guild: { id: "guild" },
          send: async (p: any) => {
            assert(committed, "No notification before committed withdrawal");
            if (fail) throw new Error("Missing access");
            assert(
              p.content.includes("NewPlayer") &&
                p.content.includes("withdrawn"),
              "Team receives clear notification"
            );
            assertEqual(
              p.allowedMentions.parse.length,
              0,
              "No unsolicited pings"
            );
            sent++;
          },
        }),
      },
    };
    return i;
  }
  try {
    const command = new SignCommand();
    const i = withGuild();
    await command.execute(i);
    assertEqual(sent, 1, "Former team notified");
    assert(
      payload(i, "editReply").content.includes("has withdrawn"),
      "Public success"
    );
    fail = true;
    const failure = withGuild();
    await command.execute(failure);
    assert(
      payload(failure, "editReply").content.includes("couldn't notify"),
      "Committed success includes actionable delivery warning"
    );
    reject = true;
    committed = false;
    await command.execute(withGuild());
    assertEqual(sent, 1, "Rejected withdrawal sends nothing");
  } finally {
    Object.assign(eventService, originals);
    eventTeamDiscordSync.sync = originalSync;
    config.channels.eventSignUps = oldChannel;
    config.roles.eventParticipantRole = oldRole;
  }
});

test("event VC start gathers confirmed members from any voice and end returns assigned members from team and side rooms", async () => {
  const config = ConfigManager.getConfig();
  const oldPicking = config.channels.teamPickingVC;
  const oldList = eventTeamService.list,
    oldRoster = eventService.roster,
    oldGet = eventService.get,
    oldGames = eventGameService.list;
  const activeEvent = { ...event, revision: 1 };
  let revision = activeEvent.revision;
  eventService.get = async () => ({ ...activeEvent, revision });
  eventGameService.list = async () => [];
  config.channels.teamPickingVC = "picking-voice";
  const guild: any = {
    id: "guild",
    available: true,
    client: { isReady: () => true, options: { intents: { has: () => true } } },
    voiceStates: { cache: new Map() },
  };
  let authorised = true;
  const organiser = { roles: { cache: { has: () => authorised } } };
  let lookup: () => Promise<any> = async () => {
    throw new Error("Member lookup unavailable");
  };
  guild.members = {
    fetchMe: async () => ({ id: "bot" }),
    fetch: async ({ user }: any) =>
      user === "organiser" ? organiser : lookup(),
  };
  const denied = new Map<string, bigint>();
  const makeVoice = (id: string) => ({
    id,
    type: ChannelType.GuildVoice,
    permissionsFor: (m: { id: string }) => ({
      has: (bits: bigint) => ((denied.get(m.id) ?? 0n) & bits) === 0n,
    }),
    guild,
    parentId: "event-category",
    members: new Map<string, any>(),
  });
  const picking = makeVoice("picking-voice"),
    blue = makeVoice("team-blue-voice"),
    red = makeVoice("team-red-voice"),
    lobby = makeVoice("unrelated-lobby");
  const channels = new Map([picking, blue, red, lobby].map((c) => [c.id, c]));
  guild.channels = { fetch: async (id: string) => channels.get(id) };
  const calls: string[] = [];
  function member(id: string, source: typeof picking, fail = false) {
    const m: any = {
      id,
      voice: {
        channelId: source.id,
        setChannel: async (destination: typeof picking) => {
          if (fail) throw new Error("Missing permissions");
          calls.push(id + ":" + destination.id);
          channels.get(m.voice.channelId)?.members.delete(id);
          destination.members.set(id, m);
          m.voice.channelId = destination.id;
        },
      },
    };
    source.members.set(id, m);
    guild.voiceStates.cache.set(id, {
      get channelId() {
        return m.voice.channelId;
      },
      member: m,
    });
    return m;
  }
  member("captain", picking);
  member("player", lobby);
  member("outsider", lobby);
  member("reserve", picking);
  member("fail", picking, true);
  member("other-team", red);
  member("missing", picking);
  eventTeamService.list = async () =>
    [
      {
        id: "blue",
        name: "Blue",
        discordRoleId: "blue-role",
        discordVoiceChannelId: blue.id,
        memberships: ["captain", "player", "reserve", "absent", "fail"].map(
          (signupId) => ({
            signupId,
            kind: signupId === "captain" ? "NON_PLAYING_CAPTAIN" : "PLAYER",
          })
        ),
      },
      {
        id: "red",
        name: "Red",
        discordRoleId: "red-role",
        discordVoiceChannelId: red.id,
        memberships: [{ signupId: "other-team" }],
      },
      {
        id: "missing",
        name: "Missing",
        discordRoleId: "missing-role",
        discordVoiceChannelId: "missing-voice",
        memberships: [{ signupId: "missing" }],
      },
    ] as any;
  eventService.roster = async () =>
    [
      "captain",
      "player",
      "reserve",
      "absent",
      "fail",
      "other-team",
      "missing",
    ].map((id) => ({
      id,
      discordUserId: id,
      status: id === "reserve" ? "RESERVE" : "CONFIRMED",
    })) as any;
  try {
    config.channels.teamPickingVC = undefined as any;
    const start = await moveEventVoice(
      guild,
      activeEvent,
      "start",
      "organiser"
    );
    config.channels.teamPickingVC = picking.id;
    assert(
      start.includes("2 moved") &&
        start.includes("1 already there") &&
        start.includes("1 not in voice") &&
        start.includes("1 unconfirmed") &&
        start.includes("1 team VC(s) unavailable") &&
        start.includes("Check current voice connections"),
      "Partial outcomes reported"
    );
    assertEqual(
      calls.join(","),
      "captain:team-blue-voice,player:team-blue-voice",
      "Confirmed assigned members move from picking and arbitrary lobby"
    );
    assert(
      lobby.members.has("outsider") && picking.members.has("reserve"),
      "Unrelated and reserve members untouched"
    );
    member("unassigned-visitor", blue);
    const end = await moveEventVoice(guild, activeEvent, "end", "organiser");
    assert(end.includes("3 moved"), "Assigned players return from both VCs");
    assert(
      blue.members.has("unassigned-visitor"),
      "Unassigned visitor not moved"
    );
    assert(
      picking.members.has("captain") &&
        picking.members.has("player") &&
        picking.members.has("other-team"),
      "All assigned source members returned"
    );
    const combined = makeVoice("combined-voice"),
      remaining = makeVoice("remaining-voice"),
      wrongSide = makeVoice("wrong-side-voice"),
      removed = makeVoice("removed-voice");
    for (const room of [combined, remaining, wrongSide, removed])
      channels.set(room.id, room);
    const sideGame = (
      room: typeof picking,
      teamIds: string[],
      status: string,
      isRemoved = false
    ) => ({
      status,
      sides: [{ id: "side", teams: teamIds.map((teamId) => ({ teamId })) }],
      audit: [
        {
          action: "SIDE_ROOM",
          next: {
            key: "side:voice",
            token: room.id,
            kind: "voice",
            name: room.id,
            categoryId: room.parentId,
            roleIds: teamIds.map((id) => id + "-role"),
            organiserId: "organiser",
            botId: "bot",
            channelId: room.id,
            removed: isRemoved,
          },
        },
      ],
    });
    eventGameService.list = async (guildId, eventId) => {
      assertEqual(guildId, guild.id, "Room lookup scoped to guild");
      assertEqual(eventId, event.id, "Room lookup scoped to event");
      return [
        sideGame(combined, ["blue", "red"], "IN_PROGRESS"),
        sideGame(remaining, ["missing"], "COMPLETED"),
        sideGame(wrongSide, ["red"], "SCHEDULED"),
        sideGame(removed, ["blue"], "COMPLETED", true),
      ] as any;
    };
    member("captain", combined);
    member("other-team", combined);
    member("missing", remaining);
    member("player", wrongSide);
    member("fail", removed, true);
    member("reserve", combined);
    member("unassigned-visitor", combined);
    const fromSides = await moveEventVoice(
      guild,
      activeEvent,
      "end",
      "organiser"
    );
    assert(
      fromSides.includes("3 moved"),
      "Both allies and a leftover terminal room return"
    );
    assertEqual(
      calls.slice(-3).join(","),
      "captain:picking-voice,other-team:picking-voice,missing:picking-voice",
      "Only eligible combined-side members are moved"
    );
    assert(
      picking.members.has("captain") &&
        picking.members.has("other-team") &&
        picking.members.has("missing"),
      "Missing permanent team VC does not block returning from a side room"
    );
    assert(
      wrongSide.members.has("player") &&
        removed.members.has("fail") &&
        combined.members.has("reserve") &&
        combined.members.has("unassigned-visitor"),
      "Wrong side, removed room, reserves and unassigned users stay untouched"
    );
    const captainState = guild.voiceStates.cache.get("captain");
    const captain = captainState.member;
    captainState.member = undefined;
    let admitted = false;
    let mutationBlocked = false;
    lookup = async () => {
      try {
        await eventGameService.mutateRoster(
          guild.id,
          activeEvent.id,
          1,
          async () => {
            admitted = true;
          }
        );
      } catch (error) {
        mutationBlocked =
          error instanceof EventRequestError &&
          error.message.includes("voice or room operation");
      }
      revision++;
      return captain;
    };
    const beforeRace = calls.length;
    const raced = await moveEventVoice(
      guild,
      activeEvent,
      "start",
      "organiser"
    );
    assert(
      mutationBlocked && !admitted,
      "Match edits cannot enter during a real move"
    );
    assertEqual(
      calls.length,
      beforeRace,
      "Changed event stops all remaining moves"
    );
    assert(
      raced.includes("Remaining players were not moved"),
      "Interrupted move is explicit"
    );
    revision = activeEvent.revision;
    for (const direction of ["start", "end"] as const) {
      const source = direction === "start" ? picking : blue;
      const destination = direction === "start" ? blue : picking;
      const departing = member("captain", source);
      const changing = member("player", source);
      guild.voiceStates.cache.get("captain").member = undefined;
      lookup = async () => {
        departing.voice.channelId = null;
        return departing;
      };
      denied.set("player", direction === "start" ? P.Connect : P.ViewChannel);
      const before = calls.length;
      const report = await moveEventVoice(
        guild,
        activeEvent,
        direction,
        "organiser"
      );
      assertEqual(departing.voice.channelId, null, "Departure is respected");
      assertEqual(
        changing.voice.channelId,
        source.id,
        "Denied access is respected"
      );
      assert(
        !calls
          .slice(before)
          .some(
            (call) => call.startsWith("captain:") || call.startsWith("player:")
          ),
        "Neither a departed member nor a denied member is moved"
      );
      assert(
        report.includes("1 failed"),
        "Denied access is a definite failure"
      );
      denied.clear();
      await moveEventVoice(guild, activeEvent, direction, "organiser");
      assertEqual(
        changing.voice.channelId,
        destination.id,
        "Retry observes restored access"
      );
    }
    // Isolate the remaining asynchronous transitions from other members.
    guild.voiceStates.cache.clear();
    for (const direction of ["start", "end"] as const) {
      const source = direction === "start" ? picking : blue;
      const destination = direction === "start" ? blue : picking;
      for (const outcome of [
        "already",
        "departure",
        "unknown",
        "missing",
        "revoked",
        "denied",
        ...(direction === "end" ? ["unrelated"] : []),
      ]) {
        const target = member("captain", source);
        guild.voiceStates.cache.get("captain").member = undefined;
        lookup = async () => {
          if (outcome === "already") target.voice.channelId = destination.id;
          if (outcome === "unrelated") target.voice.channelId = lobby.id;
          if (outcome === "departure") throw { code: 10007 };
          if (outcome === "unknown") throw new Error("Uncertain member lookup");
          if (outcome === "missing") channels.delete(destination.id);
          if (outcome === "revoked") authorised = false;
          if (outcome === "denied") denied.set("captain", P.Connect);
          return target;
        };
        const before = calls.length;
        try {
          const report = await moveEventVoice(
            guild,
            activeEvent,
            direction,
            "organiser"
          );
          assertEqual(
            calls.length,
            before,
            outcome + " prevents redundant or unsafe move"
          );
          if (outcome === "already")
            assert(
              report.includes("1 already there"),
              "Observed destination wins"
            );
          else if (outcome === "departure" || outcome === "unrelated")
            assert(
              report.includes(
                "1 " +
                  (direction === "start"
                    ? "not in voice"
                    : "not in team/side VC")
              ),
              "Verified absence or unrelated source is skipped"
            );
          else if (outcome === "revoked")
            assert(
              report.includes("Organiser permission could not be verified"),
              "Revocation interrupts transfer"
            );
          else
            assert(
              report.includes("1 failed"),
              "Unverified lookup or destination/access failure is not reported as departure"
            );
          assertEqual(
            target.voice.channelId,
            outcome === "already"
              ? destination.id
              : outcome === "unrelated"
                ? lobby.id
                : source.id,
            "Observed voice state remains authoritative"
          );
        } finally {
          channels.set(destination.id, destination);
          authorised = true;
          denied.clear();
        }
      }
    }
    guild.voiceStates.cache.clear();
    const first = member("captain", picking);
    const second = member("player", picking);
    const firstMove = first.voice.setChannel;
    first.voice.setChannel = async (target: typeof picking) => {
      await firstMove(target);
      denied.set("bot", P.MoveMembers);
    };
    try {
      const interrupted = await moveEventVoice(
        guild,
        activeEvent,
        "start",
        "organiser"
      );
      assert(
        interrupted.includes("1 moved") &&
          interrupted.includes("Bot voice permissions"),
        "Event-wide move reports bot permission loss after the first committed request"
      );
      assertEqual(
        first.voice.channelId,
        blue.id,
        "Committed move remains visible"
      );
      assertEqual(
        second.voice.channelId,
        picking.id,
        "No unsafe subsequent move"
      );
    } finally {
      denied.clear();
      first.voice.setChannel = firstMove;
    }
    const restored = await moveEventVoice(
      guild,
      activeEvent,
      "start",
      "organiser"
    );
    assert(
      restored.includes("1 moved") && restored.includes("1 already there"),
      "Restored permission moves only the remaining connected player"
    );
    assertEqual(
      second.voice.channelId,
      blue.id,
      "Second player moved on retry"
    );
    let blocked = false;
    try {
      await moveEventVoice(
        guild,
        { ...activeEvent, guildId: "other" },
        "start",
        "organiser"
      );
    } catch {
      blocked = true;
    }
    assert(blocked, "Cross-guild move rejected");
  } finally {
    config.channels.teamPickingVC = oldPicking;
    eventTeamService.list = oldList;
    eventService.roster = oldRoster;
    eventService.get = oldGet;
    eventGameService.list = oldGames;
  }
});

test("zero and absent legacy capacity act like unlimited for admission and FIFO promotions", () => {
  for (const capacity of [0, undefined, null]) {
    const policy = { state: "OPEN", capacity, signupDeadline: null } as any;
    assertEqual(
      eventAdmissionStatus(policy, 100, new Date()),
      "CONFIRMED",
      "No capacity limit"
    );
    const reserves = [
      { id: "later", queuedAt: new Date(2) },
      { id: "first", queuedAt: new Date(1) },
    ];
    assertEqual(
      eventReservePromotions(policy, 100, reserves).join(","),
      "first,later",
      "All reserves admitted in FIFO order"
    );
    assertEqual(
      eventReservePromotions(
        { ...policy, state: "CLOSED" },
        100,
        reserves,
        new Date(),
        1
      ).join(","),
      "first",
      "Closed unlimited event replaces one withdrawal"
    );
  }
});
