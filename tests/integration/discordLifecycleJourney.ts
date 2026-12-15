import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import {
  ComponentType,
  type InteractionEditReplyOptions,
  type TextChannel,
} from "discord.js";
import type {
  EventGame,
  EventGameDelivery,
  StandaloneEvent,
} from "@prisma/client";
import { prismaClient as db } from "../../src/database/prismaClient";
import { eventService } from "../../src/logic/EventService";
import { eventGameService as games } from "../../src/logic/EventGameService";
import {
  closeAvailability,
  cancelAvailability,
} from "../../src/logic/EventGameAvailability";
import {
  CHECK,
  matchesAnnouncement,
  publishEventGame,
  recoverEventGameDelivery,
  refreshEventGameMessages,
} from "../../src/logic/EventGameDiscord";
import { gameDashboard } from "../../src/commands/EventGameManagementViews";
import {
  EventManagementViews,
  type Target,
} from "../../src/commands/EventManagementPresentation";
import { OwnedInteractionSessions } from "../../src/util/OwnedInteractionSessions";
import { statsText, gameCsv } from "../../src/logic/EventGameReports";
import {
  applicationControls,
  withdrawalControls,
} from "../../src/commands/EventSignupControls";
import { DiscordResources } from "./discordResources";
import type { LiveCase } from "./discordGameJourney";

// Only ordinary message fields are forwarded. Never forward interaction flags,
// tokens, webhook options or ephemeral delivery semantics.
export async function sendPanel(
  resources: DiscordResources,
  text: TextChannel,
  payload: InteractionEditReplyOptions
) {
  return resources.send(text, {
    content: payload.content ?? undefined,
    embeds: payload.embeds,
    components: payload.components,
  });
}

export async function discordLifecycleJourney(
  resources: DiscordResources,
  event: StandaloneEvent,
  text: TextChannel,
  run: LiveCase
) {
  const guild = resources.guild;
  const actor = guild.client.user!.id;
  const owner = { userId: actor, guildId: guild.id, channelId: text.id };
  const sessions = new OwnedInteractionSessions<Target>();
  const views = new EventManagementViews(sessions);
  const token = randomBytes(12).toString("hex");
  const teams = await db.eventTeam.findMany({ where: { eventId: event.id } });
  const first = (await games.list(guild.id, event.id))[0];
  const surviving = first.deliveries[1];
  const fetchDelivery = async (delivery: EventGameDelivery) => {
    assert(delivery.messageId);
    const channel = await resources.text(delivery.channelId);
    const message = await channel.messages.fetch({
      message: delivery.messageId,
      force: true,
    });
    resources.trackMessage(message);
    return message;
  };
  const representation = async (delivery: EventGameDelivery) => {
    const message = await fetchDelivery(delivery);
    return {
      content: message.content,
      embeds: message.embeds.map((e) => e.toJSON()),
      components: message.components.map((c) => c.toJSON()),
      editedTimestamp: message.editedTimestamp,
    };
  };
  let original: Awaited<ReturnType<typeof representation>>;
  let second!: EventGame;
  let third!: EventGame;

  await run(
    "Event browser durable choice and owner-bound pagination",
    async () => {
      const message = await sendPanel(
        resources,
        text,
        await views.browser(owner, 0)
      );
      const select = message.components[0].components[0];
      assert(select.type === ComponentType.StringSelect);
      assert(select.options.some((o) => o.value === event.id));
      const id = select.customId.split(":").at(-1)!;
      assert.equal(sessions.get(id, owner)?.kind, "browser");
      assert.equal(
        sessions.get(id, { ...owner, userId: "synthetic-other" }),
        undefined
      );
      const page = message.components[1].components;
      assert(page[0].type === ComponentType.Button && page[0].disabled);
      assert(page[1].type === ComponentType.Button && page[1].disabled);
    }
  );

  await run("Open event management and signup preview payloads", async () => {
    const panel = await sendPanel(
      resources,
      text,
      await views.event(owner, event.id)
    );
    assert(panel.embeds[0].description?.includes("registration open"));
    const menu = panel.components[0].components[0];
    assert(menu.type === ComponentType.StringSelect);
    assert(menu.options.some((o) => o.value === "close"));
    const preview = await sendPanel(
      resources,
      text,
      await views.report(owner, event.id, "preview", 0)
    );
    assert(preview.embeds[0].description?.includes("Synthetic question"));
    assert(preview.embeds[0].description?.includes("Synthetic terms"));
  });

  await run(
    "Availability-first second match and duplicate publication",
    async () => {
      original = await representation(surviving);
      const input = {
        requestId: randomUUID(),
        title: "Second synthetic match",
        type: "PRACTICE",
        sides: "",
        scheduledAt: new Date(Date.now() + 7200000),
        map: "Coastal",
        settings: "Synthetic settings — Unicode 🎮 " + "x".repeat(1100),
        playersNeeded: 10,
      };
      second = await games.schedule(guild.id, event.id, actor, input);
      assert.equal(second.number, first.number + 1);
      assert.equal(second.sides.length, 0);
      assert.equal(
        (await games.schedule(guild.id, event.id, actor, input)).id,
        second.id
      );
      second = await publishEventGame(guild, second);
      const deliveries = second.deliveries;
      assert.equal(deliveries.length, 2);
      for (const d of deliveries) {
        assert.equal(d.status, "READY");
        assert(
          !first.deliveries.some((other) => other.messageId === d.messageId)
        );
        const m = await fetchDelivery(d);
        assert(matchesAnnouncement(m.embeds[0], second, d, guild.id));
        assert(m.embeds[0].description?.includes("Teams will be decided"));
        assert(m.embeds[0].description?.includes("🎮"));
        assert.equal(
          m.reactions.cache.find((r) => r.emoji.name === CHECK)?.count,
          1
        );
      }
      second = await publishEventGame(guild, second);
      assert.deepEqual(second.deliveries, deliveries);
      assert.deepEqual(await representation(surviving), original);
    }
  );

  await run(
    "Wrong-match and wrong-channel recovery cannot adopt existing messages",
    async () => {
      const delivery = second.deliveries.find(
        (d) => d.channelId === surviving.channelId
      )!;
      const other = second.deliveries.find(
        (d) => d.channelId !== delivery.channelId
      )!;
      const before = second.deliveries;
      second = await db.eventGame.update({
        where: { id: second.id },
        data: {
          deliveries: before.map((d) =>
            d.teamId === delivery.teamId
              ? { ...d, status: "SENDING", messageId: null }
              : d
          ),
        },
      });
      await assert.rejects(
        recoverEventGameDelivery(
          guild,
          second,
          delivery.teamId,
          surviving.messageId!,
          actor
        )
      );
      await assert.rejects(
        recoverEventGameDelivery(
          guild,
          second,
          delivery.teamId,
          other.messageId!,
          actor
        )
      );
      second = await recoverEventGameDelivery(
        guild,
        second,
        delivery.teamId,
        delivery.messageId!,
        actor
      );
      assert.deepEqual(
        second.deliveries.map((d) => d.messageId),
        before.map((d) => d.messageId)
      );
      assert.deepEqual(await representation(surviving), original);
    }
  );

  await run(
    "Real reaction evidence closes availability and locks roster",
    async () => {
      second = await closeAvailability(guild, second, actor, false, true);
      assert.equal(second.availabilityStatus, "CLOSED");
      assert(
        second.availability.every((r) => r.verified && r.available.length === 0)
      );
      assert.deepEqual(await refreshEventGameMessages(guild, second), []);
      for (const d of second.deliveries) {
        const m = await fetchDelivery(d);
        assert(m.embeds[0].description?.includes("Rosters locked"));
      }
      const panel = await sendPanel(
        resources,
        text,
        gameDashboard(token, second, event.title, true)
      );
      assert(panel.embeds[0].description?.includes("Roster locked"));
      const menu = panel.components[0].components[0];
      assert(menu.type === ComponentType.StringSelect);
      assert(menu.options.some((o) => o.value === "add"));
      assert(menu.options.some((o) => o.value === "swap"));
      assert(!menu.options.some((o) => o.value === "start"));
    }
  );

  await run(
    "Side selection and start affect only the selected match",
    async () => {
      second = await games.setSides(
        guild.id,
        event.id,
        second.number,
        actor,
        "red=" + teams[0].name + "|blue=" + teams[1].name,
        second.revision
      );
      const panel = await sendPanel(
        resources,
        text,
        gameDashboard(token, second, event.title, true)
      );
      const menu = panel.components[0].components[0];
      assert(
        menu.type === ComponentType.StringSelect &&
          menu.options.some((o) => o.value === "start")
      );
      second = await games.start(
        guild.id,
        event.id,
        second.number,
        actor,
        new Date(),
        second.revision
      );
      assert.equal(second.status, "IN_PROGRESS");
      assert.deepEqual(await refreshEventGameMessages(guild, second), []);
      for (const d of second.deliveries)
        assert(
          (await fetchDelivery(d)).embeds[0].description?.includes(
            "in progress"
          )
        );
      assert.deepEqual(await representation(surviving), original);
    }
  );

  await run(
    "Completed match correction and stale revision rejection",
    async () => {
      second = await games.result(guild.id, event.id, second.number, actor, {
        outcome: "DRAW",
        end: new Date(),
      });
      const old = second.revision;
      second = await games.result(guild.id, event.id, second.number, actor, {
        outcome: "DRAW",
        notes: "Synthetic corrected result",
        revision: old,
        reason: "Acceptance correction",
      });
      assert(second.revision > old);
      await assert.rejects(
        games.result(guild.id, event.id, second.number, actor, {
          outcome: "VOID",
          revision: old,
          reason: "Stale attempt",
        })
      );
      assert.deepEqual(await refreshEventGameMessages(guild, second), []);
      const panel = await sendPanel(
        resources,
        text,
        gameDashboard(token, second, event.title, true)
      );
      assert(panel.embeds[0].description?.includes("Result recorded"));
      const menu = panel.components[0].components[0];
      assert(menu.type === ComponentType.StringSelect);
      assert(menu.options.some((o) => o.value === "result"));
      assert(!menu.options.some((o) => o.value === "start"));
      assert.deepEqual(await representation(surviving), original);
    }
  );

  await run(
    "Cancellation and abandonment update durable announcements",
    async () => {
      third = await games.schedule(guild.id, event.id, actor, {
        requestId: randomUUID(),
        title: "Cancelled synthetic match",
        type: "PRACTICE",
        sides: "",
        scheduledAt: new Date(Date.now() + 10800000),
        map: "Coastal",
        settings: "",
      });
      third = await publishEventGame(guild, third);
      third = await games.result(guild.id, event.id, third.number, actor, {
        outcome: "CANCELLED",
      });
      third = await cancelAvailability(
        guild.id,
        third,
        actor,
        "Synthetic cancellation"
      );
      assert.deepEqual(await refreshEventGameMessages(guild, third), []);
      for (const d of third.deliveries) {
        const m = await fetchDelivery(d);
        assert(m.embeds[0].description?.includes("has been cancelled"));
        assert(
          m.embeds[0].description?.includes("Registration has been cancelled")
        );
      }
      third = await games.result(guild.id, event.id, third.number, actor, {
        outcome: "ABANDONED",
        reason: "Synthetic correction",
        revision: third.revision,
      });
      assert.deepEqual(await refreshEventGameMessages(guild, third), []);
      assert(
        (
          await fetchDelivery(third.deliveries[0])
        ).embeds[0].description?.includes("has been abandoned")
      );
      assert.deepEqual(await representation(surviving), original);
    }
  );

  await run(
    "Independent persisted match history and statistics export",
    async () => {
      const all = await games.list(guild.id, event.id);
      assert.deepEqual(
        all.map((g) => g.id),
        [third.id, second.id, first.id]
      );
      assert.equal(
        new Set(all.flatMap((g) => g.deliveries.map((d) => d.messageId))).size,
        6
      );
      const report = await resources.send(text, { content: statsText(all) });
      assert(report.content.includes("Unique competitive matches: 2"));
      const files = Object.entries(gameCsv(all)).map(([name, csv]) => ({
        name,
        attachment: Buffer.from(csv),
      }));
      const exported = await resources.send(text, { files });
      assert.equal(exported.attachments.size, files.length);
      for (const file of files) {
        const attachment = exported.attachments.find(
          (a) => a.name === file.name
        );
        assert(attachment);
        const response = await fetch(attachment.url, {
          signal: AbortSignal.timeout(8000),
        });
        assert(response.ok);
        assert.deepEqual(
          Buffer.from(await response.arrayBuffer()),
          file.attachment
        );
      }
    }
  );

  await run(
    "Application edit and withdrawal confirmation controls",
    async () => {
      const application = await resources.send(text, {
        content: "Synthetic application",
        components: applicationControls(event.id, true),
      });
      assert.deepEqual(
        application.components[0].components.map((c) => c.customId),
        ["ux:sign:edit:" + event.id, "ux:sign:withdraw:" + event.id]
      );
      const confirm = await resources.send(text, {
        content: "Synthetic confirmation",
        components: [withdrawalControls(token)],
      });
      assert.deepEqual(
        confirm.components[0].components.map((c) => c.customId),
        ["ux:sign:confirm:" + token, "ux:sign:cancel:" + token]
      );
      await application.edit({
        components: applicationControls(event.id, false),
      });
      const fetched = await text.messages.fetch({
        message: application.id,
        force: true,
      });
      assert.equal(fetched.components.length, 0);
    }
  );

  await run(
    "Closed registration controls and question management",
    async () => {
      event = await eventService.close(guild.id, event.id);
      const panel = await sendPanel(
        resources,
        text,
        await views.event(owner, event.id)
      );
      assert(panel.embeds[0].description?.includes("registration closed"));
      const select = panel.components[0].components[0];
      assert(
        select.type === ComponentType.StringSelect &&
          select.options.some((o) => o.value === "reopen")
      );
      const question = await sendPanel(
        resources,
        text,
        await views.questions(owner, event.id, "test-answer")
      );
      const buttons = question.components
        .flatMap((r) => r.components)
        .filter((c) => c.type === ComponentType.Button);
      assert(buttons.some((b) => b.label === "Move up" && b.disabled));
      assert(buttons.some((b) => b.label === "Move down" && b.disabled));
      const confirm = await sendPanel(
        resources,
        text,
        views.confirm(
          owner,
          { kind: "confirm", event, action: "finish" },
          "Finish synthetic event?"
        )
      );
      assert.equal(confirm.components[0].components.length, 2);
    }
  );

  await run(
    "Finished event and historical match controls become read-only",
    async () => {
      // The first journey deliberately deleted one announcement. Close its
      // outstanding registration with the explicit unknown-evidence override.
      await closeAvailability(guild, first, actor, true);
      event = await eventService.finish(guild.id, event.id);
      assert.equal(event.state, "FINISHED");
      const panel = await sendPanel(
        resources,
        text,
        await views.event(owner, event.id)
      );
      const menu = panel.components[0].components[0];
      assert(menu.type === ComponentType.StringSelect);
      assert(
        !menu.options.some((o) =>
          ["finish", "reopen", "metadata"].includes(o.value)
        )
      );
      const historical = await sendPanel(
        resources,
        text,
        gameDashboard(token, second, event.title, false)
      );
      const actions = historical.components[0].components[0];
      assert(actions.type === ComponentType.StringSelect);
      assert.deepEqual(
        actions.options.map((o) => o.value),
        ["roster", "details"]
      );
      assert(historical.embeds[0].description?.includes("read-only"));
    }
  );
}
