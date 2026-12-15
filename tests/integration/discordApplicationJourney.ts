import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ComponentType, type TextChannel, type Message } from "discord.js";
import type { StandaloneEvent, EventSignup } from "@prisma/client";
import { MojangAPI } from "../../src/api/MojangAPI";
import { prismaClient as db } from "../../src/database/prismaClient";
import { eventService } from "../../src/logic/EventService";
import { eventTeamService as teams } from "../../src/logic/EventTeamService";
import { eventDraftService as drafts } from "../../src/logic/EventDraftService";
import {
  EVENT_DRAFT_DISCLOSURE_VERSION,
  EVENT_DRAFT_DISCLOSURE_NOTICE,
} from "../../src/logic/EventDraftDisclosure";
import {
  refreshEventDraft,
  recoverEventDraftDisplay,
} from "../../src/commands/EventDraftPresentation";
import {
  EventManagementViews,
  type Target,
} from "../../src/commands/EventManagementPresentation";
import {
  eventExportCsv,
  eventRosterText,
  eventTeamListEmbeds,
} from "../../src/commands/EventPresentation";
import SignCommand from "../../src/commands/SignCommand";
import { OwnedInteractionSessions } from "../../src/util/OwnedInteractionSessions";
import { DiscordResources } from "./discordResources";
import { sendPanel } from "./discordLifecycleJourney";
import type { LiveCase } from "./discordGameJourney";

export async function discordApplicationJourney(
  resources: DiscordResources,
  event: StandaloneEvent,
  text: TextChannel,
  run: LiveCase
) {
  const guild = resources.guild;
  const actor = guild.client.user!.id;
  const owner = { userId: actor, guildId: guild.id, channelId: text.id };
  const people = Array.from({ length: 6 }, (_, n) => ({
    id: randomUUID(),
    discordSnowflake: "synthetic-applicant-" + n,
    latestIGN: "Applicant" + n,
    minecraftAccounts: [],
    primaryMinecraftAccount: randomUUID().replace(/-/g, ""),
  }));
  const original = MojangAPI.uuidToUsername;
  const answers = (n: number) => ({
    "test-answer":
      n === 0
        ? '  =SUM(1,2) "quoted"\nSecond line @everyone'
        : "Synthetic answer " + n,
    "test-choice": n % 2 === 0 ? "Red" : "Blue",
    "test-private": "PRIVATE-NOTE-" + n,
  });
  const application = (n: number) => ({
    answers: answers(n),
    formRevision: event.formRevision,
    acceptedTerms: true,
    expectedMinecraftUUID: people[n].primaryMinecraftAccount,
    draftDisclosureVersion: EVENT_DRAFT_DISCLOSURE_VERSION,
  });
  const submit = (n: number) =>
    eventService.signup(
      guild.id,
      event.id,
      people[n].discordSnowflake,
      application(n)
    );
  const roster = () => eventService.roster(guild.id, event.id);
  const teamList = () => teams.list(guild.id, event.id);
  const view = () => drafts.getDraft(guild.id, event.id);
  const management = new EventManagementViews(
    new OwnedInteractionSessions<Target>()
  );
  const sign = new SignCommand();
  let rows: EventSignup[] = [];
  let draftMessages: Message[] = [];
  const display = async () => {
    await refreshEventDraft(guild.client, guild.id, event.id);
    const saved = await view();
    assert(saved);
    assert.equal(saved.draft.displayMessageIds.length, 2);
    const messages = await Promise.all(
      saved.draft.displayMessageIds.map((id) =>
        text.messages.fetch({ message: id, force: true })
      )
    );
    for (const message of messages) {
      resources.trackMessage(message);
      assert(message.embeds[0].footer?.text.includes(saved.draft.runId));
      assert.equal(message.mentions.everyone, false);
    }
    return messages;
  };

  try {
    // Deterministic external identity verification, real isolated persistence.
    MojangAPI.uuidToUsername = async (uuid) =>
      people.find((p) => p.primaryMinecraftAccount === uuid)?.latestIGN ?? null;
    await db.player.createMany({ data: people });

    await run(
      "Application questionnaire choice and long answer payloads",
      async () => {
        const s = sign["createSession"](
          people[0].discordSnowflake,
          guild.id,
          text.id,
          event,
          [],
          undefined,
          false,
          await eventService.identity(people[0].discordSnowflake)
        );
        let message = await resources.send(text, sign["page"](s));
        assert(message.content.includes("Question 1/3"));
        assert(
          message.components[0].components.some(
            (c) => c.type === ComponentType.Button && c.label === "Answer"
          )
        );
        s.answers = answers(0);
        s.index = 1;
        message = await resources.send(text, sign["page"](s));
        const select = message.components[0].components[0];
        assert(select.type === ComponentType.StringSelect);
        assert.deepEqual(
          select.options.map((o) => o.value),
          ["0", "1"]
        );
        assert(select.options[0].default);
        assert.equal(select.maxValues, 1);
        assert.equal(select.minValues, 1);
      }
    );

    await run(
      "Application review terms and disclosure before submission",
      async () => {
        const s = sign["createSession"](
          people[0].discordSnowflake,
          guild.id,
          text.id,
          event,
          [],
          undefined,
          false,
          await eventService.identity(people[0].discordSnowflake)
        );
        s.answers = answers(0);
        s.index = s.questions.length;
        const message = await resources.send(text, sign["page"](s));
        assert(message.content.includes(event.terms));
        assert(message.content.includes(EVENT_DRAFT_DISCLOSURE_NOTICE));
        assert(
          message.components[0].components.some(
            (c) =>
              c.type === ComponentType.Button &&
              c.label === "Agree & submit" &&
              !c.disabled
          )
        );
        assert.equal(message.mentions.everyone, false);
        rows = [await submit(0)];
        assert.equal(rows[0].status, "CONFIRMED");
        assert.equal(rows[0].minecraftUUID, people[0].primaryMinecraftAccount);
      }
    );

    await run(
      "Capacity and reserve applications persist with reserve-form guidance",
      async () => {
        for (let n = 1; n < 5; n++) rows.push(await submit(n));
        assert.deepEqual(
          rows.map((r) => r.status),
          ["CONFIRMED", "CONFIRMED", "CONFIRMED", "CONFIRMED", "RESERVE"]
        );
        const s = sign["createSession"](
          people[5].discordSnowflake,
          guild.id,
          text.id,
          event,
          await roster(),
          undefined,
          false,
          await eventService.identity(people[5].discordSnowflake)
        );
        const message = await resources.send(text, sign["page"](s));
        assert(message.content.includes("reserve application"));
        const report = await sendPanel(
          resources,
          text,
          await management.report(owner, event.id, "reserves", 0)
        );
        assert(
          report.embeds[0].description?.includes(people[4].latestIGN) ||
            report.embeds[0].fields.some((f) =>
              f.value.includes(people[4].latestIGN)
            )
        );
      }
    );

    await run(
      "Application edit preserves identity and rejects stale revision",
      async () => {
        const s = sign["createSession"](
          people[0].discordSnowflake,
          guild.id,
          text.id,
          event,
          await roster(),
          rows[0],
          true,
          await eventService.identity(people[0].discordSnowflake)
        );
        assert.deepEqual(s.answers, answers(0));
        assert.equal(
          s.expectedSignupUpdatedAt?.getTime(),
          rows[0].updatedAt.getTime()
        );
        const message = await resources.send(text, sign["page"](s));
        assert(message.content.includes("SUM"));
        const update = {
          ...application(0),
          editing: true,
          expectedSignupUpdatedAt: rows[0].updatedAt,
          answers: { ...answers(0), "test-choice": "Blue" },
        };
        const updated = await eventService.signup(
          guild.id,
          event.id,
          people[0].discordSnowflake,
          update
        );
        assert.equal(updated.id, rows[0].id);
        await assert.rejects(
          eventService.signup(
            guild.id,
            event.id,
            people[0].discordSnowflake,
            update
          )
        );
        rows[0] = updated;
      }
    );

    await run(
      "Closed registration reserve promotion and frozen terms",
      async () => {
        event = await eventService.close(guild.id, event.id);
        await assert.rejects(
          eventService.update(guild.id, event.id, { terms: "Changed terms" })
        );
        const last = await submit(5);
        assert.equal(last.status, "RESERVE");
        await eventService.withdraw(
          guild.id,
          event.id,
          people[3].discordSnowflake,
          { signupId: rows[3].id, updatedAt: rows[3].updatedAt }
        );
        const current = await roster();
        assert.equal(
          current.find((r) => r.id === rows[3].id)?.status,
          "WITHDRAWN"
        );
        assert.equal(
          current.find((r) => r.id === rows[4].id)?.status,
          "CONFIRMED"
        );
        assert.equal(current.find((r) => r.id === last.id)?.status, "RESERVE");
        const message = await sendPanel(
          resources,
          text,
          await management.report(owner, event.id, "roster", 0)
        );
        assert(message.embeds[0].description?.includes(people[4].latestIGN));
        assert(message.embeds[0].description?.includes("Withdrawn"));
      }
    );

    await run(
      "Real organiser report and CSV escaping with stored answers",
      async () => {
        const current = await roster();
        const responses = await sendPanel(
          resources,
          text,
          await management.report(owner, event.id, "responses", 0)
        );
        assert(responses.embeds[0].fields.some((f) => f.value.includes("SUM")));
        const csv = eventExportCsv(event, current, []);
        assert(csv.includes(`"'  =SUM(1,2) ""quoted""`));
        assert(csv.includes("PRIVATE-NOTE-0"));
        const file = Buffer.from(csv);
        const message = await resources.send(text, {
          files: [{ attachment: file, name: "applications.csv" }],
        });
        const attachment = message.attachments.first();
        assert(attachment);
        // Use actual CDN bytes rather than just attachment metadata.
        const response = await fetch(attachment.url, {
          signal: AbortSignal.timeout(8000),
        });
        assert(response.ok);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), file);
      }
    );

    let a!: Awaited<ReturnType<typeof teams.create>>;
    let b!: Awaited<ReturnType<typeof teams.create>>;
    await run("Team configuration and captain assignment persist", async () => {
      a = await teams.create(guild.id, event.id, { name: "Alpha" });
      b = await teams.create(guild.id, event.id, { name: "Beta" });
      await teams.setCaptain(guild.id, event.id, a.id, rows[0].id);
      await teams.setCaptain(guild.id, event.id, b.id, rows[1].id);
      const list = await teamList();
      assert.equal(list.length, 2);
      const message = await resources.send(text, {
        content: eventRosterText(await roster(), list),
      });
      assert(message.content.includes("Alpha"));
      assert(message.content.includes("Beta"));
      assert(message.content.toLowerCase().includes("captain"));
    });

    await run(
      "Draft start publishes persistent owned teams and pool messages",
      async () => {
        const result = await drafts.startDraft(
          {
            guildId: guild.id,
            eventId: event.id,
            channelId: text.id,
            format: "SNAKE",
            orderedTeamIds: [a.id, b.id],
            selectedQuestionIds: ["test-choice"],
          },
          async (id) => (await resources.text(id)).guild.id
        );
        assert(result.draft.status === "ACTIVE");
        draftMessages = await display();
        const pool = draftMessages[1].embeds[0].description!;
        assert(pool.includes(people[2].latestIGN));
        assert(pool.includes(people[4].latestIGN));
        assert(pool.includes("Synthetic draft preference"));
        assert(!pool.includes("PRIVATE-NOTE"));
        assert(!pool.includes(people[5].latestIGN));
      }
    );

    await run(
      "Draft recovery rejects unrelated saved message and adopts exact display",
      async () => {
        const unrelated = await resources.send(text, {
          content: "Synthetic unrelated message",
        });
        const saved = await view();
        assert(saved);
        await db.eventDraft.update({
          where: { eventId: event.id },
          data: { displayMessageIds: [unrelated.id, draftMessages[1].id] },
        });
        await recoverEventDraftDisplay(guild.client, guild.id);
        assert.deepEqual(
          (await view())?.draft.displayMessageIds,
          draftMessages.map((m) => m.id)
        );
        assert.equal(
          (await text.messages.fetch({ message: unrelated.id, force: true }))
            .content,
          unrelated.content
        );
        await resources.deleteMessage(draftMessages[1]);
        const rebuilt = await display();
        assert.equal(rebuilt[0].id, draftMessages[0].id);
        assert.notEqual(rebuilt[1].id, draftMessages[1].id);
        draftMessages = rebuilt;
      }
    );

    await run(
      "Draft picks advance revision and replace stale roster presentation",
      async () => {
        const current = await view();
        assert(current?.nextTurn?.captainDiscordId);
        const input = {
          guildId: guild.id,
          eventId: event.id,
          channelId: text.id,
          runId: current.draft.runId,
          expectedRevision: current.draft.revision,
          captainDiscordId: current.nextTurn.captainDiscordId,
          identifier: people[2].latestIGN,
        };
        const picked = await drafts.pick(input);
        assert(picked.picked);
        await assert.rejects(drafts.pick(input));
        const messages = await display();
        assert.deepEqual(
          messages.map((m) => m.id),
          draftMessages.map((m) => m.id)
        );
        assert(
          !messages[1].embeds[0].description?.includes(people[2].latestIGN)
        );
        const next = await view();
        assert(next?.nextTurn?.captainDiscordId);
        await drafts.pick({
          ...input,
          expectedRevision: next.draft.revision,
          captainDiscordId: next.nextTurn.captainDiscordId,
          identifier: people[4].latestIGN,
        });
        const completed = await display();
        assert(
          completed[0].components
            .flatMap((r) => r.components)
            .some(
              (c) =>
                c.type === ComponentType.Button &&
                c.label === "Organiser: confirm teams"
            )
        );
        assert.equal((await view())?.draft.status, "AWAITING_CONFIRMATION");
      }
    );

    await run(
      "Draft confirmation persists teams and removes obsolete controls",
      async () => {
        const current = await view();
        assert(current);
        await drafts.confirmTeams(guild.id, event.id, {
          runId: current.draft.runId,
          expectedRevision: current.draft.revision,
        });
        const messages = await display();
        assert(messages.every((m) => m.components.length === 0));
        assert((await eventService.get(guild.id, event.id)).teamsConfirmedAt);
        const list = await teamList();
        assert.equal(list.flatMap((t) => t.memberships).length, 4);
        const report = await resources.send(text, {
          embeds: eventTeamListEmbeds(event, await roster(), list),
        });
        assert(report.embeds.length > 0);
      }
    );

    await run(
      "Completed standalone event retains durable application and draft history",
      async () => {
        event = await eventService.finish(guild.id, event.id);
        assert.equal(event.state, "FINISHED");
        await assert.rejects(submit(5));
        const panel = await sendPanel(
          resources,
          text,
          await management.event(owner, event.id)
        );
        assert(panel.embeds[0].description?.includes("finished"));
        assert.equal((await view())?.draft.status, "COMPLETED");
        assert.equal((await roster()).length, 6);
      }
    );
  } finally {
    MojangAPI.uuidToUsername = original;
  }
}
