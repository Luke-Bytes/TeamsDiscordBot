import {
  ChannelType,
  Collection,
  REST,
  MessageFlags,
  PermissionFlagsBits as P,
  PermissionsBitField,
} from "discord.js";
import EventGameCommand from "../../src/commands/EventGameCommand";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import {
  createChatInputInteraction,
  createControlInteraction,
} from "../framework/mocks";
import { eventTeamOverwrites } from "../../src/logic/EventTeamDiscordResources";
import {
  effectiveRoster,
  rosterLocked,
} from "../../src/logic/EventGameRosterState";
import { gameRooms } from "../../src/logic/EventGameRoomState";
import {
  addRosterPlayers,
  assignRosterSide,
  swapRosterPlayer,
} from "../../src/logic/EventGameRoster";
import { eventTeamService } from "../../src/logic/EventTeamService";
import type { EventGame, StandaloneEvent } from "@prisma/client";
import { test } from "../framework/test";
import {
  assert,
  assertEqual,
  assertDiscordMessagePayload,
} from "../framework/assert";
import { createEventDiscordFixture } from "../framework/eventTeamDiscordFixture";
import { prismaClient } from "../../src/database/prismaClient";
import { ConfigManager } from "../../src/ConfigManager";
import { eventService } from "../../src/logic/EventService";
import { eventGameService } from "../../src/logic/EventGameService";
import { EventRequestError } from "../../src/logic/EventRequestError";
import { parseGameSides } from "../../src/logic/EventGameRules";
import {
  roomOverwrites,
  type GameRoom,
} from "../../src/logic/EventGameRoomState";
import { moveGameVoice } from "../../src/logic/EventGameVoice";
import { moveEventVoice } from "../../src/logic/EventVoiceTransfers";
import { syncEventGameRooms } from "../../src/logic/EventGameRooms";

async function verifyInterruptedTransfer(
  evidence: "revision" | "event-read" | "match-read",
  direction: "sides" | "back" = "back"
) {
  const discord = createEventDiscordFixture("match-voice-guild");
  const config = ConfigManager.getConfig();
  const oldPicking = config.channels.teamPickingVC;
  const oldGameGet = eventGameService.get;
  const oldEventGet = eventService.get;
  const delegates = [
    prismaClient.eventGame,
    prismaClient.eventTeam,
    prismaClient.eventSignup,
    prismaClient.eventTeamMembership,
    prismaClient.player,
  ] as const;
  const originals = delegates.map((delegate) => delegate.findMany);
  const eventId = "event-voice";
  let revision = 1;
  let unavailable = false;
  const teams = ["red", "blue", "guest"].map((name) => ({
    id: name,
    name,
    deletedAt: null,
    eventId,
    discordRoleId: "role-" + name,
    discordTextChannelId: "text-" + name,
    discordVoiceChannelId: "voice-" + name,
    resourceOperation: null,
    event: {
      id: eventId,
      guildId: discord.guildId,
      state: "OPEN",
      teamsConfirmedAt: new Date(),
      draft: null,
    },
  }));
  const sides = parseGameSides("red=red|blue=blue", teams);
  const players = [...teams, teams[0]].map((team, i) => ({
    signupId: "signup-" + i,
    discordUserId: String(i + 1).repeat(18),
    minecraftUUID: String(i + 1).repeat(32),
    minecraftUsername: "Player" + i,
    teamId: team.id,
    sideId: sides[i === 0 || i === 3 ? 0 : 1].id,
  }));
  const rooms: GameRoom[] = sides.map((side, i) => ({
    key: side.id + ":voice",
    token: "token-" + i,
    kind: "voice",
    ...(i === 0 ? { voiceAccess: "connect-only" as const } : {}),
    name: "side-" + i,
    categoryId: discord.category.id,
    roleIds: [teams[i].discordRoleId],
    ...(i === 1 ? { memberIds: [players[2].discordUserId] } : {}),
    organiserId: config.roles.organiserRole,
    botId: discord.bot.id,
    channelId: "side-" + i,
    removed: false,
  }));
  const checkpoint = (action: string, next: unknown = null) => ({
    action,
    actor: "organiser",
    at: new Date(0),
    reason: null,
    previous: null,
    next: next as EventGame["audit"][number]["next"],
  });
  const game = {
    id: "match-voice",
    eventId,
    number: 1,
    status: "IN_PROGRESS",
    availabilityStatus: "CLOSED",
    revision: 1,
    sides,
    deliveries: teams.map((team) => ({
      teamId: team.id,
      channelId: team.discordTextChannelId,
      roleId: team.discordRoleId,
    })),
    availability: teams.map((team) => ({
      teamId: team.id,
      verified: true,
      eligible: players.filter((p) => p.teamId === team.id),
      available: players.slice(0, 3).filter((p) => p.teamId === team.id),
    })),
    audit: [
      checkpoint("LOCK_ROSTER"),
      checkpoint("ADD_ROSTER", [players[3]]),
      checkpoint("ASSIGN_ROSTER_SIDE", {
        player: players[2],
        sideId: sides[1].id,
      }),
      ...rooms.flatMap((room) => [
        checkpoint("SIDE_ROOM", room),
        checkpoint("SIDE_ROOM", {
          ...room,
          key: room.key.replace(":voice", ":text"),
          kind: "text",
          voiceAccess: undefined,
          channelId: room.channelId + "-text",
        }),
      ]),
    ],
  } as EventGame;
  const calls: string[] = [];
  let blocked = false;
  let admitted = false;
  try {
    config.channels.teamPickingVC = "picking-voice";
    const guild = discord.guild;
    guild.available = true;
    guild.client = {
      isReady: () => true,
      options: { intents: { has: () => true } },
    };
    guild.voiceStates = { cache: new Map() };
    discord.addMember("organiser", [config.roles.organiserRole]);
    const picking = discord.addChannel(
      config.channels.teamPickingVC,
      ChannelType.GuildVoice,
      null
    );
    for (const team of teams) discord.addRole(team.discordRoleId);
    for (const room of rooms) {
      discord.addChannel(
        room.channelId!,
        ChannelType.GuildVoice,
        room.categoryId,
        room.name,
        roomOverwrites(guild.id, room)
      );
      discord.addChannel(
        room.channelId + "-text",
        ChannelType.GuildText,
        room.categoryId,
        room.name,
        roomOverwrites(guild.id, { ...room, kind: "text" })
      );
    }
    const sideChannel = (p: (typeof players)[number]) =>
      rooms.find((room) => room.key === p.sideId + ":voice")!.channelId;
    for (const [i, p] of players.entries()) {
      const state = {
        channelId: direction === "back" ? sideChannel(p) : picking.id,
        member: {
          voice: {
            setChannel: async (target: typeof picking) => {
              calls.push(p.discordUserId);
              state.channelId = target.id;
              if (i === 0) {
                try {
                  await eventGameService.mutateRoster(
                    guild.id,
                    eventId,
                    game.number,
                    async () => {
                      admitted = true;
                    }
                  );
                } catch (error) {
                  blocked =
                    error instanceof EventRequestError &&
                    error.message.includes("voice or room operation");
                }
                if (evidence === "revision") revision++;
                else unavailable = true;
                throw new Error("Lost voice move acknowledgement");
              }
            },
          },
        },
      };
      guild.voiceStates.cache.set(p.discordUserId, state);
    }
    eventGameService.get = async () => {
      if (unavailable && evidence === "match-read") {
        unavailable = false;
        throw new Error("Match evidence unavailable");
      }
      return game;
    };
    eventService.get = async () => {
      if (unavailable && evidence === "event-read") {
        unavailable = false;
        throw new Error("Event evidence unavailable");
      }
      return { id: eventId, state: "OPEN", revision } as StandaloneEvent;
    };
    const data = [
      [game],
      teams,
      players.map((p) => ({ ...p, id: p.signupId, status: "CONFIRMED" })),
      players.map((p) => ({
        signupId: p.signupId,
        teamId: p.teamId,
        kind: "PLAYER",
      })),
      players.map((p) => ({
        discordSnowflake: p.discordUserId,
        primaryMinecraftAccount: p.minecraftUUID,
        latestIGN: p.minecraftUsername,
      })),
    ];
    delegates.forEach((delegate, i) => {
      delegate.findMany = (async () => data[i]) as any;
    });
    const report = await moveGameVoice(guild, game, "organiser", direction);
    assert(blocked && !admitted, "Match mutation is excluded during REST");
    assertEqual(
      calls.length,
      1,
      "Unverified evidence stops all remaining moves"
    );
    assert(
      report.includes("1 unconfirmed") &&
        report.includes("Check current voice connections") &&
        report.includes("Remaining players were not moved"),
      "Lost acknowledgement and interrupted transfer reported separately"
    );
    const retried = await moveGameVoice(guild, game, "organiser", direction);
    assertEqual(
      [...calls].sort().join(","),
      players
        .map((p) => p.discordUserId)
        .sort()
        .join(","),
      "Reopened transfer does not replay the player already moved"
    );
    assert(
      retried.includes("3 moved") && retried.includes("1 already there"),
      "Fresh voice evidence reports actual current outcome"
    );
    for (const p of players)
      assertEqual(
        guild.voiceStates.cache.get(p.discordUserId).channelId,
        direction === "back" ? picking.id : sideChannel(p),
        "Every player reaches their intended destination"
      );
    // Reuse the same verified current and legacy room evidence to exercise
    // changes while member lookup is outstanding, without replaying preparation.
    if (evidence === "match-read") {
      const p = players[0];
      const target = guild.voiceStates.cache.get(p.discordUserId);
      const sourceId = direction === "back" ? sideChannel(p)! : picking.id;
      const destinationId = direction === "back" ? picking.id : sideChannel(p)!;
      const destination = discord.channelMap.get(destinationId);
      const organiser = discord.memberMap.get("organiser");
      const originalFetch = guild.members.fetch;
      const member = target.member;
      const originalPermissions = destination.permissionsFor;
      for (const outcome of [
        "already",
        "departure",
        "unknown",
        "missing",
        "revoked",
        "denied",
        ...(direction === "back" ? ["unrelated"] : []),
      ]) {
        target.channelId = sourceId;
        target.member = undefined;
        guild.members.fetch = async (query: any) => {
          if (query.user !== p.discordUserId) return originalFetch(query);
          if (outcome === "already") target.channelId = destinationId;
          if (outcome === "unrelated") target.channelId = "unrelated";
          if (outcome === "departure") throw { code: 10007 };
          if (outcome === "unknown")
            throw new Error("Member lookup unavailable");
          if (outcome === "missing") discord.channelMap.delete(destinationId);
          if (outcome === "revoked")
            organiser.roles.cache.delete(config.roles.organiserRole);
          if (outcome === "denied")
            destination.permissionsFor = () => ({ has: () => false });
          return member;
        };
        const before = calls.length;
        try {
          const report = await moveGameVoice(
            guild,
            game,
            "organiser",
            direction
          );
          assertEqual(
            calls.length,
            before,
            outcome + " cannot cause a new move"
          );
          if (outcome === "already")
            assert(
              report.includes("4 already there"),
              "Already moved is observed"
            );
          else if (outcome === "departure" || outcome === "unrelated")
            assert(
              report.includes(
                "1 " +
                  (direction === "back" ? "not in side VC" : "not connected")
              ),
              "Verified departure or unrelated source skipped"
            );
          else if (outcome === "revoked")
            assert(
              report.includes("Organiser permission could not be verified"),
              "Revocation interrupts transfer"
            );
          else
            assert(
              report.includes("1 failed"),
              "Unknown evidence or denied destination is not departure"
            );
          assertEqual(
            target.channelId,
            outcome === "already"
              ? destinationId
              : outcome === "unrelated"
                ? "unrelated"
                : sourceId,
            "Observed voice state remains authoritative"
          );
        } finally {
          guild.members.fetch = originalFetch;
          target.member = member;
          organiser.roles.cache.set(
            config.roles.organiserRole,
            discord.roleMap.get(config.roles.organiserRole)
          );
          discord.channelMap.set(destinationId, destination);
          destination.permissionsFor = originalPermissions;
        }
      }
    }
    assertEqual(
      discord.operations.length,
      0,
      "Saved room evidence is preserved"
    );
  } finally {
    delegates.forEach((delegate, i) => {
      delegate.findMany = originals[i] as any;
    });
    eventGameService.get = oldGameGet;
    eventService.get = oldEventGet;
    config.channels.teamPickingVC = oldPicking;
    discord.restore();
  }
}

for (const evidence of ["revision", "event-read", "match-read"] as const) {
  test(`match voice return holds admission and stops on ${evidence} before retrying from observed voice state`, () =>
    verifyInterruptedTransfer(evidence));
}

test("match move to sides reuses verified current and legacy rooms, stops on unavailable evidence and resumes safely", () =>
  verifyInterruptedTransfer("match-read", "sides"));

test("standalone match handlers preserve authoritative records across announcement, roster, rooms, voice, result and successor", async () => {
  const discord = createEventDiscordFixture("journey-guild");
  const config = ConfigManager.getConfig();
  const oldPicking = config.channels.teamPickingVC;
  const eventId = "a".repeat(24);
  let event = {
    id: eventId,
    guildId: discord.guildId,
    title: "Cup",
    state: "OPEN",
    revision: 0,
    teamsConfirmedAt: new Date(0),
    capacity: null,
    draft: null,
  };
  const teams = ["RedTeam", "BlueTeam", "GuestTeam", "EmptyTeam"].map(
    (name, i) => ({
      id: String(i + 1).repeat(24),
      name,
      eventId,
      deletedAt: null,
      discordRoleId: "role-" + i,
      discordTextChannelId: "text-" + i,
      discordVoiceChannelId: "voice-" + i,
      resourceOperation: null,
      event,
    })
  );
  const signups = [0, 0, 0, 0, 1, 2, 0].map((team, i) => ({
    id: "signup-" + i,
    eventId,
    status: "CONFIRMED",
    discordUserId: String(i + 1).repeat(18),
    minecraftUUID: String(i + 1).repeat(32),
    minecraftUsername: "Player" + i,
    teamId: teams[team].id,
  }));
  const identities = signups.map((p) => ({
    discordSnowflake: p.discordUserId,
    primaryMinecraftAccount: p.minecraftUUID,
    latestIGN: p.minecraftUsername,
  }));
  const memberships = signups.map((p) => ({
    eventId,
    signupId: p.id,
    teamId: p.teamId,
    kind: "PLAYER",
  }));
  let games: EventGame[] = [];
  let afterGameUpdate: ((data: any) => void) | undefined;
  const restore: (() => void)[] = [];
  // Only the database and Discord transport are replaced; the actual command,
  // service transactions, revision checks, and delivery/room logic execute.
  function patch(target: any, key: string, fn: any) {
    const original = target[key];
    target[key] = fn;
    restore.push(() => {
      target[key] = original;
    });
  }
  const copy = <T>(value: T): T => structuredClone(value);
  const latest = (number = 1) => copy(games.find((g) => g.number === number)!);
  const matching = (where: any): EventGame[] => {
    if (!where) return games;
    if (where.AND)
      return games.filter((g) =>
        where.AND.every((w: any) => matching(w).includes(g))
      );
    return games.filter(
      (g) =>
        (!where.eventId || where.eventId === g.eventId) &&
        (!where.event?.guildId || where.event.guildId === event.guildId) &&
        (where.number === undefined || where.number === g.number) &&
        (!where.requestId || where.requestId === g.requestId) &&
        (!where.status ||
          (typeof where.status === "string"
            ? where.status === g.status
            : where.status.in.includes(g.status))) &&
        (!where.audit ||
          g.audit.some((a) => a.action === where.audit.some.action))
    );
  };
  const messages = new Map<string, any>();
  const reactions = new Map<string, Set<string>>();
  let announcementPosts = 0,
    rosterPosts = 0,
    rosterEdits = 0,
    losePost = true,
    loseRoom = true,
    failRefresh = false;
  const unavailable = new Set<string>();
  const guild = discord.guild;
  const actor = "organiser";
  const command = new EventGameCommand();
  function wireText(channel: any) {
    const saved = new Collection<string, any>();
    channel.isTextBased = () => true;
    channel.isThread = () => false;
    channel.messages = {
      fetch: async (query: any) => {
        const id = typeof query === "string" ? query : query.message;
        if (!id) return saved;
        if (unavailable.has(id) || !saved.has(id))
          throw new Error("Message unavailable");
        return saved.get(id);
      },
    };
    const store = (payload: any, announcement: boolean) => {
      assertDiscordMessagePayload(payload);
      const id = announcement
        ? "announcement-" + ++announcementPosts
        : "roster-" + ++rosterPosts;
      const users = new Set<string>();
      reactions.set(id, users);
      const message: any = {
        id,
        author: { id: discord.bot.id },
        content: payload.content,
        embeds: payload.embeds ?? [],
        components: payload.components ?? [],
        attachments: new Collection(),
        reactions: { cache: new Collection() },
        react: async () => {
          message.reactions.cache.set("check", {
            emoji: { name: "✅", id: null },
            users: {
              fetch: async () =>
                new Collection(
                  [...users].map((id) => [id, { id, bot: false }])
                ),
            },
          });
        },
        edit: async (next: any) => {
          assertDiscordMessagePayload(next);
          if (announcement && failRefresh)
            throw new Error("Synthetic refresh failure");
          if (!announcement) rosterEdits++;
          Object.assign(message, {
            ...next,
            embeds:
              next.embeds?.map((e: any) => e.toJSON?.() ?? e) ?? message.embeds,
          });
          return message;
        },
      };
      saved.set(id, message);
      messages.set(id, message);
      return message;
    };
    channel.storeAnnouncement = (payload: any) => store(payload, true);
    channel.send = async (payload: any) => store(payload, false);
  }
  const oldNormalGame = CurrentGameManager.getCurrentGame();
  const oldIdentity = JSON.stringify(identities);
  const oldMembership = JSON.stringify(memberships);
  const run = async (
    subcommand: string,
    strings: Record<string, string> = {},
    integers: Record<string, number> = {},
    booleans: Record<string, boolean> = {}
  ) => {
    const i = createChatInputInteraction(actor, {
      guild,
      member: discord.memberMap.get(actor),
      channelId: "admin",
      commandName: "event-game",
      subcommand,
      strings: { event: eventId, ...strings },
      integers,
      booleans,
    });
    Object.assign(i, {
      deferReply: async (payload: any) => {
        i.deferred = true;
        i.replies.push({ type: "deferReply", payload });
      },
      id: "request-" + (games.length + 1),
      followUp: async (payload: any) => {
        i.replies.push({ type: "followUp", payload });
      },
    });
    await command.execute(i);
    for (const r of i.replies) assertDiscordMessagePayload(r.payload);
    return i.replies;
  };
  const control = async (
    customId: string,
    value?: string,
    message?: any,
    channelId = "admin",
    failEdit = false,
    afterDefer?: () => void
  ) => {
    const i = createControlInteraction(
      value === undefined ? "button" : "string-select",
      customId,
      actor,
      {
        guild,
        member: discord.memberMap.get(actor),
        channelId,
        values: value === undefined ? [] : [value],
      }
    );
    Object.assign(i, {
      deferReply: async (payload: any) => {
        i.deferred = true;
        i.replies.push({ type: "deferReply", payload });
      },
      client: guild.client,
      ...(message ? { message } : {}),
      followUp: async (payload: any) => {
        i.replies.push({ type: "followUp", payload });
      },
    });
    if (afterDefer) {
      const defer = i.deferUpdate.bind(i);
      i.deferUpdate = async () => {
        await defer();
        afterDefer();
      };
    }
    if (failEdit)
      i.editReply = async () => {
        throw new Error("Synthetic private delivery diagnostic");
      };
    if (value === undefined) await command.handleButtonPress(i);
    else await command.handleSelectMenu(i);
    for (const r of i.replies) assertDiscordMessagePayload(r.payload);
    return i.replies;
  };
  const component = (replies: any[], action: string) => {
    const id = replies
      .flatMap((r) => r.payload?.components ?? [])
      .flatMap((row) => (row.toJSON?.() ?? row).components)
      .find((c) => c.custom_id?.startsWith("ux:eg:" + action + ":"))?.custom_id;
    assert(id, "Expected " + action + " control");
    return id as string;
  };
  try {
    guild.client = {
      token: "offline-fixture-token",
      user: { id: discord.bot.id },
      isReady: () => true,
      options: { intents: { has: () => true } },
    };
    guild.available = true;
    guild.voiceStates = { cache: new Map() };
    discord.addMember(actor, [config.roles.organiserRole]);
    for (const p of signups)
      discord.addMember(p.discordUserId, [
        teams.find((t) => t.id === p.teamId)!.discordRoleId,
      ]);
    config.channels.teamPickingVC = "journey-picking";
    const picking = discord.addChannel(
      config.channels.teamPickingVC,
      ChannelType.GuildVoice,
      null
    );
    for (const team of teams) {
      discord.addRole(team.discordRoleId);
      for (const kind of ["text", "voice"] as const) {
        const channel = discord.addChannel(
          kind === "text"
            ? team.discordTextChannelId
            : team.discordVoiceChannelId,
          kind === "text" ? ChannelType.GuildText : ChannelType.GuildVoice,
          discord.category.id,
          kind + "-" + team.name,
          eventTeamOverwrites(
            guild.id,
            team.discordRoleId,
            config.roles.organiserRole,
            discord.bot.id,
            kind
          )
        );
        if (kind === "text") wireText(channel);
      }
    }
    for (const delegate of [
      prismaClient.game,
      prismaClient.gameParticipation,
      prismaClient.eloHistory,
      prismaClient.season,
    ])
      for (const method of [
        "create",
        "createMany",
        "update",
        "updateMany",
        "upsert",
        "delete",
        "deleteMany",
      ])
        patch(delegate, method, async () => {
          throw new Error("Unexpected normal game/season write");
        });
    patch(prismaClient, "$transaction", async (work: any) => {
      const before = copy({ event, games });
      try {
        return await work(prismaClient);
      } catch (error) {
        event = before.event;
        games = before.games;
        throw error;
      }
    });
    patch(prismaClient.standaloneEvent, "findFirst", async ({ where }: any) =>
      where.id === event.id && where.guildId === event.guildId
        ? copy(event)
        : null
    );
    patch(
      prismaClient.standaloneEvent,
      "updateMany",
      async ({ where }: any) => {
        if (where.id !== event.id || where.revision !== event.revision)
          return { count: 0 };
        event = { ...event, revision: event.revision + 1 };
        return { count: 1 };
      }
    );
    patch(prismaClient.eventTeam, "findMany", async () =>
      copy(teams.map((t) => ({ ...t, event })))
    );
    patch(prismaClient.eventSignup, "findMany", async () => copy(signups));
    patch(prismaClient.eventTeamMembership, "findMany", async () =>
      copy(memberships)
    );
    patch(prismaClient.player, "findMany", async () => copy(identities));
    patch(prismaClient.eventGame, "findMany", async ({ where }: any) =>
      copy([...matching(where)].sort((a, b) => b.number - a.number))
    );
    patch(prismaClient.eventGame, "findFirst", async ({ where }: any) =>
      copy([...matching(where)].sort((a, b) => b.number - a.number)[0] ?? null)
    );
    patch(prismaClient.eventGame, "findUnique", async ({ where }: any) =>
      copy(matching(where.eventId_number ?? where)[0] ?? null)
    );
    patch(prismaClient.eventGame, "create", async ({ data }: any) => {
      const game = {
        id: String(data.number + 5).repeat(24),
        status: "SCHEDULED",
        availabilityStatus: "OPEN",
        actualStartAt: null,
        actualEndAt: null,
        result: null,
        participationStatus: "UNRECORDED",
        revision: 0,
        availabilityToken: null,
        availabilityClosedAt: null,
        availabilityClosedBy: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        ...data,
        deliveries: data.deliveries.map((d: any) => ({
          messageId: null,
          attemptId: null,
          attemptedAt: null,
          ...d,
        })),
      };
      games.push(copy(game));
      return copy(game);
    });
    patch(prismaClient.eventGame, "update", async ({ where, data }: any) => {
      const current = games.find((g) => g.id === where.id)!;
      assert(current, "Exact match update");
      const updated = {
        ...current,
        ...data,
        revision: current.revision + data.revision.increment,
        audit: data.audit
          ? [...current.audit, ...[data.audit.push].flat()]
          : current.audit,
      };
      games = games.map((g) => (g.id === current.id ? copy(updated) : g));
      afterGameUpdate?.(data);
      return copy(updated);
    });
    patch(REST.prototype, "post", async (route: string, options: any) => {
      if (route === "/guilds/" + guild.id + "/channels") {
        const body = options.body;
        const id = await discord.create({
          guild,
          resource: body.type === ChannelType.GuildVoice ? "voice" : "text",
          name: body.name,
          reason: options.reason,
          parentId: body.parent_id,
          overwrites: body.permission_overwrites.map((o: any) => ({
            ...o,
            allow: BigInt(o.allow),
            deny: BigInt(o.deny),
          })),
        });
        if (body.type === ChannelType.GuildText)
          wireText(discord.channelMap.get(id));
        if (loseRoom) {
          loseRoom = false;
          throw new Error("Lost creation acknowledgement");
        }
        return { id };
      }
      const match = /^\/channels\/([^/]+)\/messages$/.exec(route);
      assert(match, "Only fixture Discord routes are allowed");
      const message = discord.channelMap
        .get(match![1])
        .storeAnnouncement(options.body);
      if (losePost) {
        losePost = false;
        throw new Error("Lost announcement acknowledgement");
      }
      return { id: message.id };
    });
    await run("announce", {
      time: "2026-12-12T19:00:00Z",
      map: "Coastal",
      type: "OFFICIAL",
      title: "Journey",
    });
    assertEqual(games.length, 1, "Persisted announcement creates one match");
    assertEqual(
      latest().deliveries[0].status,
      "SENDING",
      "Lost delivery remains uncertain"
    );
    await run(
      "recover",
      { team: teams[0].name, message: "announcement-1" },
      { game: 1 }
    );
    assert(
      latest().deliveries.every((d) => d.status === "READY"),
      "Exact announcement recovered and reactions seeded"
    );
    assertEqual(announcementPosts, 4, "Recovery does not resend");
    const delivery = latest().deliveries[0];
    const message = messages.get(delivery.messageId!);
    const row = message.components[0].toJSON?.() ?? message.components[0];
    const openId = row.components[0].custom_id;
    assert(openId, "Announcement includes management control");
    const rejected = await control(
      openId,
      undefined,
      { ...message, id: "wrong" },
      delivery.channelId
    );
    assert(
      JSON.stringify(rejected).includes("not a verified announcement"),
      "Unrelated announcement refused"
    );
    const wrongChannel = await control(
      openId,
      undefined,
      message,
      latest().deliveries[1].channelId
    );
    assert(
      JSON.stringify(wrongChannel).includes("not a verified announcement"),
      "Wrong channel refused"
    );
    const foreignGuild = { ...guild, id: "foreign-guild" };
    const foreign = createControlInteraction("button", openId, actor, {
      guild: foreignGuild,
      member: discord.memberMap.get(actor),
      channelId: delivery.channelId,
    });
    Object.assign(foreign, {
      client: guild.client,
      message,
      followUp: async (payload: any) => {
        foreign.replies.push({ type: "followUp", payload });
      },
    });
    await command.handleButtonPress(foreign);
    assert(
      JSON.stringify(foreign.replies).includes("Game not found in this event"),
      "Wrong guild refused"
    );
    const publicEntry = await control(
      openId,
      undefined,
      message,
      delivery.channelId
    );
    const slashEntry = await run("manage", {}, { game: 1 });
    component(publicEntry, "select");
    component(slashEntry, "select");
    for (const entry of [publicEntry, slashEntry])
      assert(
        entry.some(
          (r: any) =>
            r.type === "deferReply" &&
            r.payload.flags === MessageFlags.Ephemeral
        ),
        "Management entry remains private"
      );
    await run(
      "sides",
      { red: teams[0].name, blue: teams[1].name },
      { game: 1 }
    );
    assertEqual(latest().sides.length, 2, "Sides persisted");
    for (const i of [0, 4, 5])
      reactions
        .get(
          latest().deliveries.find((d) => d.teamId === signups[i].teamId)!
            .messageId!
        )!
        .add(signups[i].discordUserId);
    unavailable.add(latest().deliveries[2].messageId!);
    await run("lock", {}, { game: 1 });
    assertEqual(
      latest().availabilityStatus,
      "CLOSING",
      "Incomplete evidence prevents lock"
    );
    assert(
      latest().availability[3].verified &&
        !latest().availability[3].available.length &&
        !latest().availability[2].verified,
      "Verified empty differs from unavailable"
    );
    unavailable.clear();
    await run("lock", {}, { game: 1 });
    assert(rosterLocked(latest()), "Roster locked after reaction retry");
    const frozen = JSON.stringify(latest().availability);
    const stale = latest();
    reactions.get(delivery.messageId!)!.add(signups[1].discordUserId);
    const registered = await run("registered", {}, { game: 1 });
    assert(
      JSON.stringify(registered).includes("Player1"),
      "New substitute visible"
    );
    await run("swap", { out: "Player0", in: "Player1" }, { game: 1 });
    await run("add", { player: "Player2", player2: "Player3" }, { game: 1 });
    await run("pick", { player: "Player5", side: "blue" }, { game: 1 });
    await run("pick", { player: "Player5", side: "pool" }, { game: 1 });
    await run("pick", { player: "Player5", side: "blue" }, { game: 1 });
    assertEqual(
      effectiveRoster(latest())
        .map((p) => p.minecraftUsername)
        .sort()
        .join(","),
      "Player1,Player2,Player3,Player4,Player5",
      "Effective roster correct"
    );
    const currentRevision = latest().revision;
    await run("add", { player: "Player2" }, { game: 1 });
    assertEqual(
      latest().revision,
      currentRevision,
      "Duplicate addition refused"
    );
    let staleRejected = false;
    try {
      await swapRosterPlayer(guild, stale, actor, "Player0", "Player1");
    } catch (error) {
      staleRejected =
        error instanceof EventRequestError &&
        error.message.includes("Game changed");
    }
    assert(staleRejected, "Stale roster mutation refused");
    assertEqual(
      JSON.stringify(latest().availability),
      frozen,
      "Frozen evidence unchanged"
    );
    assertEqual(latest().participants.length, 0, "No inferred participation");
    const blockedPreparation: string[] = [];
    discord.beforeCreate = async () => {
      const before = JSON.stringify({ event, games, memberships });
      const attempts = {
        cleanup: () => syncEventGameRooms(guild, latest(), actor, true),
        add: () => addRosterPlayers(guild, latest(), actor, ["Player6"]),
        guest: () =>
          assignRosterSide(guild, latest(), actor, signups[5].id, "pool"),
        team: () =>
          eventTeamService.update(guild.id, eventId, teams[0].id, {
            name: "Changed",
          }),
      };
      for (const [name, attempt] of Object.entries(attempts)) {
        try {
          await attempt();
        } catch (error) {
          if (
            !(error instanceof EventRequestError) ||
            !error.message.includes("operation")
          )
            throw error;
          blockedPreparation.push(name);
        }
      }
      assertEqual(
        JSON.stringify({ event, games, memberships }),
        before,
        "Room preparation excludes actual persisted eligibility and cleanup mutations"
      );
      discord.beforeCreate = undefined;
    };
    await run("rooms", {}, { game: 1 });
    assertEqual(
      blockedPreparation.sort().join(","),
      "add,cleanup,guest,team",
      "Preparation rejects reverse competition"
    );
    assert(
      gameRooms(latest()).some((r) => !r.channelId),
      "Uncertain room intent retained"
    );
    // Permission loss after a real resource was created must not submit
    // additional creates, while the acknowledged channel stays owned.
    const beforePermissions = discord.bot.permissions;
    discord.afterCreate = async () => {
      discord.bot.permissions = new PermissionsBitField(
        beforePermissions.bitfield
      ).remove(P.Administrator, P.ManageChannels);
      discord.afterCreate = undefined;
    };
    try {
      const interrupted = await run("rooms", {}, { game: 1 });
      assert(
        JSON.stringify(interrupted).includes("permissions"),
        "Room preparation reports lost bot permission"
      );
      assertEqual(
        discord.requests.length,
        2,
        "No further channel create after bot permission loss"
      );
      assertEqual(
        gameRooms(latest()).length,
        2,
        "Only actual created resources retain live ownership"
      );
      assert(
        gameRooms(latest()).every(
          (r) => r.channelId && discord.channelMap.has(r.channelId)
        ),
        "Acknowledged resources remain owned"
      );
    } finally {
      discord.bot.permissions = beforePermissions;
      discord.afterCreate = undefined;
    }
    // Model an authoritative account conflict becoming visible after the
    // next room creation intent commits, not a stale slash control.
    const guest = signups[5];
    const previousIdentity = identities[5].primaryMinecraftAccount;
    const beforeGuestRooms = JSON.stringify(gameRooms(latest()));
    const beforeGuestRevision = event.revision;
    afterGameUpdate = (data) => {
      const room = data.audit?.push?.next;
      if (
        room?.memberIds?.includes(guest.discordUserId) &&
        room.channelId === null &&
        !room.removed
      ) {
        identities[5].primaryMinecraftAccount = "f".repeat(32);
        afterGameUpdate = undefined;
      }
    };
    try {
      const interrupted = await run("rooms", {}, { game: 1 });
      assert(
        JSON.stringify(interrupted).includes("guest is no longer eligible"),
        "Changed guest identity is rejected during preparation"
      );
      assertEqual(
        discord.requests.length,
        2,
        "No stale guest access grant was attempted"
      );
      assertEqual(
        JSON.stringify(gameRooms(latest())),
        beforeGuestRooms,
        "Only previous ownership retained; unused intent retired"
      );
      assert(
        event.revision > beforeGuestRevision,
        "Actual persisted intent transition advanced event revision"
      );
      assertEqual(
        signups[5].minecraftUUID,
        previousIdentity,
        "Original signup identity remains intact"
      );
      assertEqual(
        memberships[5].teamId,
        teams[2].id,
        "Guest source team remains intact"
      );
      assert(
        effectiveRoster(latest()).some(
          (p) => p.signupId === guest.id && p.minecraftUUID === previousIdentity
        ),
        "Frozen match roster remains intact"
      );
    } finally {
      identities[5].primaryMinecraftAccount = previousIdentity;
      afterGameUpdate = undefined;
    }
    await run("rooms", {}, { game: 1 });
    const rooms = gameRooms(latest());
    assertEqual(rooms.length, 4, "Four exact temporary resources");
    assertEqual(discord.requests.length, 4, "Room retry does not duplicate");
    assertEqual(rosterPosts, 2, "One roster notification per side");
    const blue = rooms.find(
      (r) =>
        r.kind === "voice" && r.memberIds?.includes(signups[5].discordUserId)
    )!;
    const blueChannel = discord.channelMap.get(blue.channelId);
    assertEqual(
      blueChannel.permissionOverwrites.cache.get(guild.id).deny.bitfield,
      P.Connect,
      "Connect-only deny"
    );
    assertEqual(
      blueChannel.permissionOverwrites.cache.get(signups[5].discordUserId).allow
        .bitfield,
      P.Connect,
      "Guest Connect grant"
    );
    assert(
      !blueChannel.permissionOverwrites.cache.has(teams[0].discordRoleId),
      "No opponent grant"
    );
    await run("rooms", {}, { game: 1 });
    assertEqual(
      rosterPosts,
      2,
      "Repeated room sync does not duplicate messages"
    );
    assertEqual(rosterEdits, 0, "Unchanged messages are not edited");
    // A valid private review does not carry continuing authorisation.
    for (const action of ["rooms", "move", "clear"]) {
      const review = await control(
        component(await run("manage", {}, { game: 1 }), "select"),
        action
      );
      const confirmation = component(review, "confirm");
      const before = JSON.stringify({ event, games, memberships });
      const operations = discord.operations.length;
      const requests = discord.requests.length;
      const member = discord.memberMap.get(actor);
      try {
        const rejected = await control(
          confirmation,
          undefined,
          undefined,
          "admin",
          false,
          () => {
            member.roles.cache.delete(config.roles.organiserRole);
          }
        );
        assert(
          rejected.some(
            (r: any) =>
              r.payload.flags === MessageFlags.Ephemeral &&
              r.payload.content?.includes("no longer have permission")
          ),
          action + " requires fresh organiser authority after acknowledgement"
        );
        assertEqual(
          JSON.stringify({ event, games, memberships }),
          before,
          "Permission loss preserves saved ownership and roster"
        );
        assertEqual(
          discord.operations.length,
          operations,
          "No external resource mutation"
        );
        assertEqual(
          discord.requests.length,
          requests,
          "No unsafe creation request"
        );
      } finally {
        member.roles.cache.set(
          config.roles.organiserRole,
          discord.roleMap.get(config.roles.organiserRole)
        );
      }
    }
    const staleRoster = await run("manage", {}, { game: 1 });
    const addSelection = await control(component(staleRoster, "select"), "add");
    const addReview = await control(
      component(addSelection, "select"),
      signups[6].id
    );
    const oldRosterControl = component(
      await control(component(addReview, "save")),
      "confirm"
    );
    await run("add", { player: "Player6" }, { game: 1 });
    assertEqual(
      rosterPosts,
      2,
      "Late addition updates existing roster notification"
    );
    assertEqual(rosterEdits, 1, "Only changed side notification edited");
    assert(
      messages
        .get(
          gameRooms(latest()).find(
            (r) =>
              r.kind === "text" && r.roleIds.includes(teams[0].discordRoleId)
          )!.rosterMessageId!
        )
        .content.includes("Player6"),
      "Updated notification includes late player"
    );
    await control(oldRosterControl);
    assertEqual(
      effectiveRoster(latest()).length,
      6,
      "Stale interactive addition cannot duplicate roster"
    );
    const attendance = await control(
      component(await run("manage", {}, { game: 1 }), "select"),
      "attendance"
    );
    assert(
      JSON.stringify(attendance).includes("Absent (4)") &&
        JSON.stringify(attendance).includes("Player6"),
      "Actual attendance report identifies missing locked starters"
    );
    failRefresh = true;
    const refresh = await run("recover", {}, { game: 1 });
    assert(
      JSON.stringify(refresh).includes("could not be refreshed"),
      "Failed refresh reported"
    );
    failRefresh = false;
    await run("recover", {}, { game: 1 });
    // Saved grants must remain identical before adopting an existing room.
    const savedOverwrites = blueChannel.permissionOverwrites.cache;
    const unsafeOverwrites = new Collection(savedOverwrites);
    unsafeOverwrites.delete(signups[5].discordUserId);
    blueChannel.permissionOverwrites.cache = unsafeOverwrites;
    const beforeUnsafePreparation = JSON.stringify(latest());
    const beforeUnsafeOperations = discord.operations.length;
    try {
      const refused = await run("rooms", {}, { game: 1 });
      assert(
        JSON.stringify(refused).includes("permissions have changed"),
        "Changed side grants reject adoption"
      );
      assertEqual(
        JSON.stringify(latest()),
        beforeUnsafePreparation,
        "Unsafe access cannot rewrite saved room ownership"
      );
      assertEqual(
        discord.operations.length,
        beforeUnsafeOperations,
        "Unsafe grants are not silently edited"
      );
    } finally {
      blueChannel.permissionOverwrites.cache = savedOverwrites;
    }
    let loseMove = true;
    let rejectMove = true;
    const competing: string[] = [];
    let failedPlayer: string | undefined;
    for (const p of effectiveRoster(latest())) {
      const state: any = {
        channelId: picking.id,
        member: {
          voice: {
            setChannel: async (target: any) => {
              if (loseMove) {
                const before = JSON.stringify({ event, games, memberships });
                const resourceOperations = discord.operations.length;
                const attempts = {
                  eventMove: async () =>
                    moveEventVoice(
                      guild,
                      await eventService.get(guild.id, eventId),
                      "start",
                      actor
                    ),
                  rooms: () => syncEventGameRooms(guild, latest(), actor, true),
                  add: () =>
                    addRosterPlayers(guild, latest(), actor, ["Player6"]),
                  guest: () =>
                    assignRosterSide(
                      guild,
                      latest(),
                      actor,
                      signups[5].id,
                      "pool"
                    ),
                  team: () =>
                    eventTeamService.update(guild.id, eventId, teams[0].id, {
                      name: "Changed",
                    }),
                  result: () =>
                    eventGameService.result(guild.id, eventId, 1, actor, {
                      outcome: "CANCELLED",
                    }),
                  finish: () => eventService.finish(guild.id, eventId),
                };
                for (const [name, attempt] of Object.entries(attempts)) {
                  try {
                    await attempt();
                  } catch (error) {
                    if (
                      error instanceof EventRequestError &&
                      error.message.includes("operation")
                    )
                      competing.push(name);
                    else throw error;
                  }
                }
                assertEqual(
                  JSON.stringify({ event, games, memberships }),
                  before,
                  "Competition leaves actual saved match/event evidence unchanged"
                );
                assertEqual(
                  discord.operations.length,
                  resourceOperations,
                  "Competition cannot mutate Discord resources"
                );
              } else if (rejectMove) {
                rejectMove = false;
                failedPlayer = p.discordUserId;
                throw { code: 50013 };
              }
              discord.channelMap
                .get(state.channelId)
                ?.members.delete(p.discordUserId);
              target.members.set(p.discordUserId, {});
              state.channelId = target.id;
              if (loseMove) {
                loseMove = false;
                throw new Error("Lost move acknowledgement");
              }
            },
          },
        },
      };
      guild.voiceStates.cache.set(p.discordUserId, state);
      picking.members.set(p.discordUserId, {});
    }
    const sides = await run("move", { direction: "sides" }, { game: 1 });
    assert(
      JSON.stringify(sides).includes("4 moved") &&
        JSON.stringify(sides).includes("2 unconfirmed"),
      "Failed and lost-acknowledgement moves require observation"
    );
    assertEqual(
      competing.sort().join(","),
      "add,eventMove,finish,guest,result,rooms,team",
      "Persisted match movement excludes competing event and match APIs"
    );
    assert(
      !!failedPlayer &&
        guild.voiceStates.cache.get(failedPlayer).channelId === picking.id,
      "Rejected move has not changed observed voice state"
    );
    const retriedMove = await run("move", { direction: "sides" }, { game: 1 });
    assert(
      JSON.stringify(retriedMove).includes("5 already there") &&
        JSON.stringify(retriedMove).includes("1 moved"),
      "Retry moves only the player whose request did not take effect"
    );
    const firstReturning = guild.voiceStates.cache.get(
      effectiveRoster(latest())[0].discordUserId
    );
    const originalMove = firstReturning.member.voice.setChannel;
    const pickingPermissions = picking.permissionsFor;
    let lostBotPermission = false;
    const savedRooms = JSON.stringify(gameRooms(latest()));
    firstReturning.member.voice.setChannel = async (destination: any) => {
      await originalMove(destination);
      lostBotPermission = true;
    };
    picking.permissionsFor = (member: any) =>
      member.id === discord.bot.id && lostBotPermission
        ? { has: (bits: bigint) => (bits & P.MoveMembers) === 0n }
        : pickingPermissions(member);
    try {
      const back = await run("move", { direction: "back" }, { game: 1 });
      assert(
        JSON.stringify(back).includes("1 moved") &&
          JSON.stringify(back).includes("Bot voice permissions"),
        "Lost bot permission stops the remaining moves"
      );
      assertEqual(
        [...guild.voiceStates.cache.values()].filter(
          (s: any) => s.channelId === picking.id
        ).length,
        1,
        "Only the committed return changed observed state"
      );
      assertEqual(
        JSON.stringify(gameRooms(latest())),
        savedRooms,
        "Bot permission loss preserves ownership"
      );
    } finally {
      firstReturning.member.voice.setChannel = originalMove;
      picking.permissionsFor = pickingPermissions;
    }
    const back = await run("move", { direction: "back" }, { game: 1 });
    assert(
      JSON.stringify(back).includes("5 moved") &&
        JSON.stringify(back).includes("1 already there"),
      "Restored permission returns only remaining players"
    );
    await run("move", { direction: "sides" }, { game: 1 });
    const management = await run("manage", {}, { game: 1 });
    const start = component(
      await control(component(management, "select"), "start"),
      "confirm"
    );
    const failedStart = await control(
      start,
      undefined,
      undefined,
      "admin",
      true
    );
    assertEqual(
      latest().status,
      "IN_PROGRESS",
      "Interactive start persisted despite failed response"
    );
    assert(
      failedStart.some(
        (r: any) =>
          r.type === "followUp" &&
          r.payload.flags === MessageFlags.Ephemeral &&
          r.payload.content.includes("Changes may already be saved") &&
          r.payload.content.includes("/event-game manage")
      ),
      "Private recovery tells organiser to verify saved state"
    );
    assert(
      !JSON.stringify(failedStart).includes(
        "Synthetic private delivery diagnostic"
      ),
      "Internal failure diagnostic not exposed"
    );
    const resultOptions = await control(
      component(await run("manage", {}, { game: 1 }), "select"),
      "result"
    );
    const winnerOptions = await control(
      component(resultOptions, "select"),
      "WIN"
    );
    const resultForm = await control(
      component(winnerOptions, "select"),
      latest().sides[0].id
    );
    const obsoleteModal = await control(component(resultForm, "form"));
    const obsoleteResultId = obsoleteModal
      .find((r: any) => r.type === "modal")
      .payload.toJSON().custom_id;
    await run("result", { outcome: "WIN", winner: "red" }, { game: 1 });
    assertEqual(
      latest().status,
      "COMPLETED",
      "Result saved even when occupied cleanup is refused"
    );
    assertEqual(gameRooms(latest()).length, 4, "Occupied side rooms preserved");
    await run("move", { direction: "back" }, { game: 1 });
    await run(
      "participants",
      { team: teams[0].name, players: "Player1,Player2,Player3,Player6" },
      { game: 1, revision: latest().revision }
    );
    await run(
      "participants",
      { team: teams[1].name, players: "Player4" },
      { game: 1, revision: latest().revision }
    );
    await run(
      "participants",
      { team: teams[2].name, players: "Player5" },
      { game: 1, revision: latest().revision }
    );
    assertEqual(
      latest().participationStatus,
      "COMPLETE",
      "Explicit actual participation recorded"
    );
    assertEqual(
      latest().result?.winnerSideId,
      latest().sides[0].id,
      "Exact winning side persisted"
    );
    assertEqual(
      latest().participants.length,
      6,
      "Only explicitly recorded actual participants"
    );
    const guestParticipant = latest().participants.find(
      (p) => p.signupId === signups[5].id
    );
    assertEqual(
      guestParticipant?.teamId,
      teams[2].id,
      "Actual guest record retains source team"
    );
    assertEqual(
      guestParticipant?.sideId,
      latest().sides[1].id,
      "Actual guest record retains selected side"
    );
    assertEqual(
      guestParticipant?.minecraftUUID,
      signups[5].minecraftUUID,
      "Historical identity preserved"
    );
    await run("announce", {
      time: "2026-12-12T20:00:00Z",
      map: "Coastal",
      type: "PRACTICE",
      title: "Successor",
    });
    assertEqual(games.length, 2, "Successor persisted separately");
    const successor = latest(2);
    // Model corrupted persisted ownership, not an authorised roster mutation.
    // Neither match may delete a room while another live checkpoint claims it.
    games[1] = {
      ...successor,
      audit: [
        ...successor.audit,
        {
          action: "SIDE_ROOM",
          actor,
          at: new Date(0),
          reason: null,
          previous: null,
          next: blue as EventGame["audit"][number]["next"],
        },
      ],
    };
    const beforeUnsafeCleanup = discord.operations.length;
    const refused = await run("rooms", {}, { game: 1 });
    assert(
      JSON.stringify(refused).includes("ownership"),
      "Conflicting room ownership reported"
    );
    assertEqual(
      discord.operations.length,
      beforeUnsafeCleanup,
      "No resource deleted while ownership is ambiguous"
    );
    assertEqual(
      gameRooms(latest()).length,
      4,
      "Both matches' saved room evidence retained"
    );
    games[1] = successor;
    blueChannel.parentId = "incorrect-category";
    await run("rooms", {}, { game: 1 });
    assert(
      discord.channelMap.has(blue.channelId),
      "Incorrectly located room not deleted"
    );
    blueChannel.parentId = blue.categoryId;
    const originalFetch = guild.channels.fetch;
    const originalType = blueChannel.type;
    const originalGuild = blueChannel.guild;
    const unrelated = discord.addChannel(
      "unrelated-room",
      ChannelType.GuildVoice,
      blue.categoryId
    );
    for (const failure of [
      "unknown",
      "empty-lookup",
      "cross-guild",
      "wrong-type",
      "misbound",
    ]) {
      const originalCheckpoint = gameRooms(latest()).find(
        (r) => r.channelId === blue.channelId
      );
      try {
        if (failure === "unknown")
          guild.channels.fetch = async (id: string, ...args: any[]) => {
            if (id === blue.channelId) throw { code: 50013 };
            return originalFetch(id, ...args);
          };
        if (failure === "empty-lookup")
          guild.channels.fetch = async (id: string, ...args: any[]) =>
            id === blue.channelId ? null : originalFetch(id, ...args);
        if (failure === "cross-guild")
          blueChannel.guild = { id: "foreign-guild" };
        if (failure === "wrong-type") blueChannel.type = ChannelType.GuildText;
        if (failure === "misbound")
          guild.channels.fetch = async (id: string, ...args: any[]) =>
            id === blue.channelId ? unrelated : originalFetch(id, ...args);
        await run("rooms", {}, { game: 1 });
        assert(
          discord.channelMap.has(blue.channelId),
          failure + " must not delete the saved room"
        );
        assert(
          discord.channelMap.has(unrelated.id),
          failure + " must not delete unrelated resource"
        );
        assertEqual(
          JSON.stringify(
            gameRooms(latest()).find((r) => r.channelId === blue.channelId)
          ),
          JSON.stringify(originalCheckpoint),
          failure + " retains exact ownership checkpoint"
        );
      } finally {
        guild.channels.fetch = originalFetch;
        blueChannel.type = originalType;
        blueChannel.guild = originalGuild;
      }
    }
    discord.failDelete.add(blue.channelId);
    await run("rooms", {}, { game: 1 });
    assert(
      gameRooms(latest()).some((r) => r.channelId === blue.channelId),
      "Interrupted cleanup retains ownership"
    );
    discord.failDelete.clear();
    // The delete succeeded at Discord but its response was lost. The next
    // lookup must explicitly prove absence before retiring the checkpoint.
    const originalDelete = blueChannel.delete;
    const pendingCleanup: string[] = [];
    blueChannel.delete = async () => {
      const before = JSON.stringify({ event, games, memberships });
      for (const [name, attempt] of Object.entries({
        prepare: () => syncEventGameRooms(guild, latest(), actor),
        move: () => moveGameVoice(guild, latest(), actor, "back"),
      })) {
        try {
          await attempt();
        } catch (error) {
          if (
            !(error instanceof EventRequestError) ||
            !error.message.includes("operation")
          )
            throw error;
          pendingCleanup.push(name);
        }
      }
      assertEqual(
        JSON.stringify({ event, games, memberships }),
        before,
        "Cleanup retains persisted ownership while outstanding"
      );
      await originalDelete();
      throw new Error("Lost delete acknowledgement");
    };
    try {
      await run("rooms", {}, { game: 1 });
      assertEqual(
        pendingCleanup.sort().join(","),
        "move,prepare",
        "Cleanup excludes preparation and movement"
      );
      assert(
        !discord.channelMap.has(blue.channelId),
        "Discord deletion actually committed"
      );
      assert(
        gameRooms(latest()).some((r) => r.channelId === blue.channelId),
        "Unknown deletion retains checkpoint"
      );
      guild.channels.fetch = async (id: string, ...args: any[]) => {
        if (id === blue.channelId) throw { code: 10003 };
        return originalFetch(id, ...args);
      };
      await run("rooms", {}, { game: 1 });
      assertEqual(
        gameRooms(latest()).length,
        0,
        "Verified absence retires ownership; cleanup retry removes remaining rooms"
      );
      assertEqual(
        discord.operations.filter(
          (op: string) => op === "delete:" + blue.channelId
        ).length,
        2,
        "No repeated deletion after verified absence"
      );
    } finally {
      blueChannel.delete = originalDelete;
      guild.channels.fetch = originalFetch;
    }
    for (const team of teams)
      assert(
        discord.channelMap.has(team.discordTextChannelId) &&
          discord.channelMap.has(team.discordVoiceChannelId),
        "Permanent resources remain"
      );
    const successorBeforeReplay = JSON.stringify(latest(2));
    const originalBeforeReplay = JSON.stringify(latest());
    await control(start);
    await control(oldRosterControl);
    const oldResult = createControlInteraction(
      "modal",
      obsoleteResultId,
      actor,
      {
        guild,
        member: discord.memberMap.get(actor),
        channelId: "admin",
      }
    );
    Object.assign(oldResult, {
      followUp: async (payload: any) => {
        oldResult.replies.push({ type: "followUp", payload });
      },
    });
    await command.handleModalSubmit(oldResult);
    assert(
      JSON.stringify(oldResult.replies).includes("Game changed"),
      "Stale result form refused"
    );
    assertEqual(
      JSON.stringify(latest(2)),
      successorBeforeReplay,
      "Obsolete start, roster and result controls cannot mutate successor"
    );
    assertEqual(
      JSON.stringify(latest()),
      originalBeforeReplay,
      "Old controls cannot rewrite completed match"
    );
    assertEqual(
      CurrentGameManager.getCurrentGame(),
      oldNormalGame,
      "Normal Friendly War lifecycle unchanged"
    );
    assertEqual(
      JSON.stringify(identities),
      oldIdentity,
      "Identity ownership preserved"
    );
    assertEqual(
      JSON.stringify(memberships),
      oldMembership,
      "Authoritative guest team preserved"
    );
    assertEqual(
      JSON.stringify(latest().availability),
      frozen,
      "Final frozen registration preserved"
    );
  } finally {
    for (const undo of restore.reverse()) undo();
    config.channels.teamPickingVC = oldPicking;
    discord.restore();
  }
});
