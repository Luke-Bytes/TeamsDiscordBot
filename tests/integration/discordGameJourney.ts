import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  ChannelType,
  PermissionFlagsBits as P,
  ComponentType,
} from "discord.js";
import type {
  EventGame,
  EventGameDelivery,
  StandaloneEvent,
} from "@prisma/client";
import { ConfigManager } from "../../src/ConfigManager";
import { prismaClient as db } from "../../src/database/prismaClient";
import { eventService } from "../../src/logic/EventService";
import { eventTeamService } from "../../src/logic/EventTeamService";
import { EventTeamDiscordSync } from "../../src/logic/EventTeamDiscordSync";
import { eventGameService as games } from "../../src/logic/EventGameService";
import {
  CHECK,
  matchesAnnouncement,
  publishEventGame,
  reactionUsers,
  recoverEventGameDelivery,
  refreshEventGameMessages,
} from "../../src/logic/EventGameDiscord";
import { syncEventGameRooms } from "../../src/logic/EventGameRooms";
import {
  gameRooms,
  roomOverwrites,
  type GameRoom,
} from "../../src/logic/EventGameRoomState";
import {
  eventTeamOverwrites,
  sameOverwrites,
} from "../../src/logic/EventTeamDiscordResources";
import { isUnknownMessage } from "../../src/util/DiscordFailures";
import { DiscordResources, noMentions, info } from "./discordResources";
import { eventSignupControls } from "../../src/commands/EventSignupControls";
import { sideRosterPayload } from "../../src/logic/EventGameRoomRoster";
import {
  gameHistorySummary,
  registeredGameReport,
  gameCsv,
} from "../../src/logic/EventGameReports";

export type LiveCase = (
  name: string,
  work: () => Promise<void>
) => Promise<void>;

export async function discordGameJourney(
  resources: DiscordResources,
  run: LiveCase,
  lifecycleFixtureOnly = false
) {
  const guild = resources.guild;
  const actor = guild.client.user!.id;
  const config = ConfigManager.getConfig();
  const prefix = resources.ledger.run.slice(-8);
  let event!: StandaloneEvent;
  let categoryId!: string;
  let organiserId!: string;
  let game!: EventGame;

  const teamSync = new EventTeamDiscordSync(db, resources.create);
  const roomDeps = { service: games, db, create: resources.create };
  const reload = () => games.get(guild.id, event.id, game.number);
  const fetchAnnouncement = async (d: EventGameDelivery) => {
    assert(d.messageId);
    const channel = await resources.text(d.channelId);
    const message = await channel.messages.fetch({
      message: d.messageId,
      force: true,
    });
    resources.trackMessage(message);
    return message;
  };
  const setDelivery = async (
    d: EventGameDelivery,
    patch: Partial<EventGameDelivery>
  ) => {
    // Controlled acknowledgement checkpoint, only in the isolated database.
    game = await db.eventGame.update({
      where: { id: game.id },
      data: {
        deliveries: game.deliveries.map((row) =>
          row.teamId === d.teamId ? { ...row, ...patch } : row
        ),
      },
    });
  };

  await run("Isolated category and organiser role", async () => {
    categoryId = await resources.category();
    organiserId = await resources.role("organiser");
    const category = await guild.channels.fetch(categoryId, { force: true });
    assert(category?.type === ChannelType.GuildCategory);
    assert(
      category.permissionOverwrites.cache.get(guild.id)?.deny.has(P.ViewChannel)
    );
    const role = (await guild.roles.fetch()).get(organiserId);
    assert(
      role &&
        !role.managed &&
        !role.mentionable &&
        role.permissions.bitfield === 0n
    );
    // Redirect only this worker's cached configuration. Never write config.json.
    config.channels.eventCategory = categoryId;
    config.roles.organiserRole = organiserId;
  });

  await run("Real isolated event and team fixtures", async () => {
    event = await eventService.create(guild.id, actor, {
      title: "Discord integration " + prefix,
      description: "Synthetic test event",
      terms: "Synthetic terms",
    });
    event = await eventService.setQuestions(guild.id, event.id, [
      {
        id: "test-answer",
        label: "Synthetic question",
        type: "LONG_TEXT",
        required: true,
      },
    ]);
    event = await eventService.open(guild.id, event.id);
    for (const name of ["red", "blue"])
      await eventTeamService.create(guild.id, event.id, {
        name: "IT-" + prefix + "-" + name,
      });
    // Empty synthetic teams deliberately have no member assignments. The
    // production confirmation command requires a roster, which is not a live
    // human-interaction test; seed only the confirmed-team checkpoint.
    event = await db.standaloneEvent.update({
      where: { id: event.id },
      data: { teamsConfirmedAt: new Date() },
    });
    assert.equal((await eventService.get(guild.id)).id, event.id);
  });

  await run("Production team role text and voice provisioning", async () => {
    const result = await teamSync.sync(guild.client, guild.id, event.id);
    for (const failure of result.failures)
      info("Team provisioning failure " + failure.code);
    assert(result.complete);
    const teams = await db.eventTeam.findMany({ where: { eventId: event.id } });
    assert.equal(teams.length, 2);
    for (const team of teams) {
      assert(
        team.discordRoleId &&
          team.discordTextChannelId &&
          team.discordVoiceChannelId
      );
      assert.equal(resources.ledger.require(team.discordRoleId).kind, "role");
      const role = (await guild.roles.fetch()).get(team.discordRoleId);
      assert(
        role &&
          !role.managed &&
          role.permissions.bitfield === 0n &&
          !role.mentionable
      );
      for (const [kind, id] of [
        ["text", team.discordTextChannelId],
        ["voice", team.discordVoiceChannelId],
      ] as const) {
        assert.equal(resources.ledger.require(id).kind, kind);
        const channel = await guild.channels.fetch(id, { force: true });
        assert(channel && channel.parentId === categoryId);
        assert(
          sameOverwrites(
            channel,
            eventTeamOverwrites(guild.id, role.id, organiserId, actor, kind)
          )
        );
      }
    }
  });

  await run("Idempotent team reconciliation", async () => {
    const ids = resources.ledger.entries().map((r) => r.id);
    const result = await teamSync.sync(guild.client, guild.id, event.id);
    for (const failure of result.failures)
      info("Team reconciliation failure " + failure.code);
    assert(result.complete);
    assert.deepEqual(
      resources.ledger.entries().map((r) => r.id),
      ids
    );
  });

  const teams = await db.eventTeam.findMany({
    where: { eventId: event.id },
    orderBy: { name: "asc" },
  });
  const text = await resources.text(teams[0].discordTextChannelId!);
  // The live signup post uses the actual durable controls and synthetic event.
  let unrelatedId!: string;
  await run("Signup post durable controls and mention safety", async () => {
    const post = await resources.send(text, {
      content:
        "**" +
        event.title +
        "**\nUse the buttons below to sign up or manage your application.",
      components: [eventSignupControls(event.id)],
    });
    unrelatedId = post.id;
    const controls = post.components[0].components;
    assert.equal(controls.length, 2);
    assert(controls.every((c) => c.type === ComponentType.Button));
    assert.deepEqual(
      controls.map((c) => c.customId),
      ["ux:sign:up:" + event.id, "ux:sign:view:" + event.id]
    );
    assert.equal(post.mentions.users.size, 0);
    assert.equal(post.mentions.roles.size, 0);
  });

  await run("Persist scheduled event match and real publication", async () => {
    game = await games.schedule(guild.id, event.id, actor, {
      requestId: randomUUID(),
      title: "Synthetic Discord match",
      type: "OFFICIAL",
      sides: "red=" + teams[0].name + "|blue=" + teams[1].name,
      scheduledAt: new Date(Date.now() + 3600000),
      map: "Coastal",
      settings: "Synthetic settings",
    });
    game = await publishEventGame(guild, game);
    assert.equal(game.deliveries.length, 2);
    for (const d of game.deliveries) {
      assert.equal(d.status, "READY");
      const message = await fetchAnnouncement(d);
      assert(matchesAnnouncement(message.embeds[0], game, d, guild.id));
      assert(message.embeds[0].title?.includes("Synthetic Discord match"));
      assert.equal(message.content, "<@&" + d.roleId + ">");
      assert.equal(message.mentions.everyone, false);
      assert.deepEqual([...message.mentions.roles.keys()], [d.roleId]);
      const control = message.components[0].components[0];
      assert(control.type === ComponentType.Button);
      assert.equal(control.label, "Manage match");
      assert.equal(
        control.customId,
        "ux:eg:open:" + event.id + ":" + game.number + ":" + game.id
      );
    }
    assert.deepEqual((await reload()).deliveries, game.deliveries);
  });

  if (lifecycleFixtureOnly) {
    game = await games.result(guild.id, event.id, game.number, actor, {
      outcome: "DRAW",
    });
    assert.deepEqual(await refreshEventGameMessages(guild, game), []);
    await resources.deleteMessage(await fetchAnnouncement(game.deliveries[0]));
    return { event, text, categoryId };
  }

  await run("Reaction seed and bot exclusion", async () => {
    for (const d of game.deliveries) {
      const message = await fetchAnnouncement(d);
      const reaction = message.reactions.cache.find(
        (r) => r.emoji.name === CHECK
      );
      assert(reaction && reaction.me && reaction.count === 1);
      const users = await reactionUsers(guild, game, d);
      assert(users && users.size === 0);
    }
  });

  await run("Exact announcement ownership and delivery recovery", async () => {
    const original = game.deliveries.find((d) => d.channelId === text.id)!;
    const originalId = original.messageId!;
    const before = (await text.messages.fetch({ limit: 10 })).size;
    await setDelivery(original, { status: "SENDING", messageId: null });
    assert.equal(
      game.deliveries.find((d) => d.teamId === original.teamId)?.status,
      "SENDING"
    );
    await assert.rejects(
      recoverEventGameDelivery(
        guild,
        game,
        original.teamId,
        unrelatedId,
        actor
      ),
      /not the exact bot announcement/
    );
    game = await recoverEventGameDelivery(
      guild,
      game,
      original.teamId,
      originalId,
      actor
    );
    const recovered = game.deliveries.find(
      (d) => d.teamId === original.teamId
    )!;
    assert.equal(recovered.status, "READY");
    assert.equal(recovered.messageId, originalId);
    assert.equal((await text.messages.fetch({ limit: 10 })).size, before);
  });

  await run("Reaction reseeding is idempotent", async () => {
    const original = game.deliveries[0];
    await setDelivery(original, { status: "SENT" });
    game = await publishEventGame(guild, game, undefined, original.teamId);
    const d = game.deliveries.find((row) => row.teamId === original.teamId)!;
    assert.equal(d.status, "READY");
    assert.equal(d.messageId, original.messageId);
    const message = await fetchAnnouncement(d);
    assert.equal(
      message.reactions.cache.find((r) => r.emoji.name === CHECK)?.count,
      1
    );
  });

  await run(
    "Production side room provisioning and exact permissions",
    async () => {
      const result = await syncEventGameRooms(
        guild,
        game,
        actor,
        false,
        roomDeps
      );
      assert.equal(result.incomplete, false);
      game = await reload();
      const rooms = gameRooms(game);
      assert.equal(rooms.length, 4);
      for (const room of rooms) {
        const channel = await guild.channels.fetch(room.channelId!, {
          force: true,
        });
        assert(channel && channel.parentId === categoryId);
        assert.equal(resources.ledger.require(channel.id).kind, room.kind);
        assert(sameOverwrites(channel, roomOverwrites(guild.id, room)));
        if (channel.type === ChannelType.GuildVoice) {
          const everyone = channel.permissionOverwrites.cache.get(guild.id)!;
          assert(everyone.deny.has(P.Connect));
          assert(!everyone.deny.has(P.ViewChannel));
          assert(!everyone.deny.has(P.Speak));
          for (const id of room.roleIds)
            assert(
              channel.permissionOverwrites.cache.get(id)?.allow.has(P.Connect)
            );
          assert(
            channel.permissionsFor(guild.roles.everyone)?.has(P.Connect) ===
              false
          );
        }
      }
      const ids = resources.ledger.entries().map((r) => r.id);
      const repeated = await syncEventGameRooms(
        guild,
        game,
        actor,
        false,
        roomDeps
      );
      assert.equal(repeated.incomplete, false);
      assert.deepEqual(
        resources.ledger.entries().map((r) => r.id),
        ids
      );
      game = await reload();
    }
  );

  await run(
    "Guest Connect overwrite accepted on isolated side voice",
    async () => {
      // The guild owner already bypasses channel permission overwrites. Using
      // that ID for a controlled guest grant changes no real member access,
      // membership or roles. The saved match roster remains synthetic.
      assert.notEqual(guild.ownerId, actor);
      const existing = gameRooms(game).find((r) => r.kind === "voice")!;
      const room: GameRoom = {
        ...existing,
        name: "guest-policy-" + prefix,
        token: randomUUID(),
        memberIds: [guild.ownerId],
        channelId: null,
      };
      const id = await resources.create({
        guild,
        resource: "voice",
        name: room.name,
        reason: resources.ledger.run + "-guest-voice",
        parentId: categoryId,
        overwrites: roomOverwrites(guild.id, room),
      });
      const channel = await guild.channels.fetch(id, { force: true });
      assert(channel?.type === ChannelType.GuildVoice);
      assert(sameOverwrites(channel, roomOverwrites(guild.id, room)));
      assert(
        channel.permissionOverwrites.cache
          .get(guild.ownerId)
          ?.allow.has(P.Connect)
      );
      const everyone = channel.permissionOverwrites.cache.get(guild.id)!;
      assert(
        everyone.deny.has(P.Connect) &&
          !everyone.deny.has(P.ViewChannel) &&
          !everyone.deny.has(P.Speak)
      );
      // This standalone permission probe is not a saved game room. Remove it
      // before further publications: its role overwrite must not masquerade
      // as an authorised team resource. The ledger still verifies absence.
      await channel.delete(resources.ledger.run + "-guest-probe-complete");
    }
  );

  await run(
    "Announcement refresh preserves reactions and identity",
    async () => {
      assert.deepEqual(await refreshEventGameMessages(guild, game), []);
      for (const d of game.deliveries) {
        const message = await fetchAnnouncement(d);
        assert(matchesAnnouncement(message.embeds[0], game, d, guild.id));
        assert(
          message.embeds[0].fields.some((f) => f.name.includes("CHANNELS"))
        );
        assert.equal(
          message.reactions.cache.find((r) => r.emoji.name === CHECK)?.count,
          1
        );
      }
    }
  );

  await run("Production roster and result report payloads", async () => {
    const side = game.sides[0];
    const room = gameRooms(game).find((r) => r.key === side.id + ":text")!;
    const roster = await resources.send(
      await resources.text(room.channelId!),
      sideRosterPayload(game, side, room.roleIds)
    );
    assert(roster.content.includes("Locked roster"));
    const report = registeredGameReport(game, game.availability);
    const rosterMessage = await resources.send(text, { content: report });
    assert(rosterMessage.content.includes("Registered Players"));
    game = await games.result(guild.id, event.id, game.number, actor, {
      outcome: "DRAW",
    });
    const summary = gameHistorySummary(game);
    const result = await resources.send(text, { content: summary });
    assert(result.content.toLowerCase().includes("draw"));
    const files = Object.entries(gameCsv([game])).map(([name, csv]) => ({
      attachment: Buffer.from(csv),
      name,
    }));
    const csv = await resources.send(text, { files });
    assert.deepEqual(
      [...csv.attachments.values()].map((a) => a.name).sort(),
      files.map((f) => f.name).sort()
    );
    assert([...csv.attachments.values()].every((a) => a.size > 0));
  });

  await run("Completed match refresh and deleted message failure", async () => {
    assert.deepEqual(await refreshEventGameMessages(guild, game), []);
    const d = game.deliveries[0];
    const message = await fetchAnnouncement(d);
    assert(message.embeds[0].description?.includes("has ended"));
    await resources.deleteMessage(message);
    await assert.rejects(
      message.channel.messages.fetch({ message: message.id, force: true }),
      isUnknownMessage
    );
    assert.deepEqual(await refreshEventGameMessages(guild, game), [d.teamId]);
    assert.equal(await reactionUsers(guild, game, d), null);
    // Saved message identity remains authoritative; missing is not reposted.
    assert.equal((await reload()).deliveries[0].messageId, message.id);
  });

  await run(
    "Production room cleanup preserves unrelated resources",
    async () => {
      const ids = gameRooms(game).map((r) => r.channelId!);
      const result = await syncEventGameRooms(
        guild,
        game,
        actor,
        true,
        roomDeps
      );
      assert.equal(result.incomplete, false);
      game = await reload();
      assert.equal(gameRooms(game).length, 0);
      const channels = await guild.channels.fetch();
      assert(ids.every((id) => !channels.has(id)));
      assert(channels.has(text.id));
      assert(channels.has(categoryId));
      const unrelated = await text.messages.fetch({
        message: unrelatedId,
        force: true,
      });
      assert.equal(unrelated.id, unrelatedId);
    }
  );
  return { event, text, categoryId };
}
