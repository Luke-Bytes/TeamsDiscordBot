import {
  EventRequestError,
  eventRequestMessage,
} from "../logic/EventRequestError";
import { randomUUID } from "crypto";
import { executeEventGame } from "./EventGameCommands";
import {
  eventAutocomplete,
  respondToEvent,
  respondToEventSummary,
  respondToGameReport,
} from "./EventCommandSupport";
import { eventStatusLabel } from "../util/DiscordPresentation";
import { formatTimestamp } from "../util/Utils";
import { eventTeamService } from "../logic/EventTeamService";
import { eventDraftService } from "../logic/EventDraftService";
import {
  registerEventTeamCommands,
  executeEventTeam,
  teamSyncText,
} from "./EventTeamCommands";
import {
  registerEventDraftCommands,
  executeEventDraft,
  handleEventDraftButton,
  StartDraft,
} from "./EventDraftCommands";
import { EVENT_DRAFT_CONTROL } from "./EventDraftPresentation";
import {
  EVENT_BULK_CONTROL,
  showEventBulkPreview,
  handleEventBulkButton,
} from "./EventTeamBulkConfirmation";
import { remindIncompleteEventSignups } from "./EventSignupReminder";
import { ConfigManager } from "../ConfigManager";
import { syncEventDiscord } from "../logic/EventDiscordSync";
import { regularEventSignupOpen } from "../logic/EventPolicy";
import { moveEventVoice } from "../logic/EventVoiceTransfers";
import {
  AttachmentBuilder,
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";
import { Command } from "./CommandInterface";
import { PermissionsUtil } from "../util/PermissionsUtil";
import {
  eventService,
  eventQuestions,
  EventQuestion,
} from "../logic/EventService";
import {
  eventExportCsv,
  eventRosterText,
  eventTeamSummary,
  eventDisplay,
  eventResponseGrid,
  eventStatsEmbed,
} from "./EventPresentation";
import {
  eventDeletePrompt,
  handleEventDeleteButton,
} from "./EventDeleteConfirmation";

function date(value: string | null): Date | null | undefined {
  if (value === null) return undefined;
  if (value === "none") return null;
  if (
    !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new EventRequestError(
      "Use an ISO date with a timezone, e.g. 2027-01-30T19:00:00Z, or none."
    );
  }
  return new Date(value);
}

export default class EventCommand implements Command {
  name = "event";
  description = "Configure standalone events and inspect sign-ups.";
  buttonIds = [
    "event_delete_confirm:",
    "event_delete_cancel:",
    EVENT_DRAFT_CONTROL,
    EVENT_BULK_CONTROL,
  ];
  data = new SlashCommandBuilder()
    .setName(this.name)
    .setDescription(this.description);

  constructor(private readonly startDraft?: StartDraft) {
    registerEventTeamCommands(this.data);
    registerEventDraftCommands(this.data);
    this.data.addSubcommandGroup((group) => {
      group
        .setName("vc")
        .setDescription("Move standalone event teams between voice channels");
      for (const action of ["start", "end"]) {
        group.addSubcommand((sub) =>
          sub
            .setName(action)
            .setDescription(
              action === "start"
                ? "Move event players from team picking to their team VCs"
                : "Move event players from their team VCs back to team picking"
            )
            .addStringOption((o) =>
              o
                .setName("event")
                .setDescription("Event ID (defaults to current)")
                .setAutocomplete(true)
            )
        );
      }
      return group;
    });
    for (const name of ["create", "edit"]) {
      this.data.addSubcommand((sub) => {
        sub.setName(name).setDescription(`${name} an event`);
        if (name === "edit")
          sub.addStringOption((o) =>
            o
              .setName("event")
              .setDescription("Event ID (defaults to current)")
              .setAutocomplete(true)
          );
        sub
          .addStringOption((o) =>
            o
              .setName("title")
              .setDescription("Event title")
              .setMaxLength(100)
              .setRequired(name === "create")
          )
          .addStringOption((o) =>
            o
              .setName("description")
              .setDescription("Event description")
              .setMaxLength(3000)
              .setRequired(name === "create")
          )
          .addStringOption((o) =>
            o
              .setName("terms")
              .setDescription("Terms players must accept (frozen on opening)")
              .setMaxLength(4000)
              .setRequired(name === "create")
          )
          .addStringOption((o) =>
            o
              .setName("starts-at")
              .setDescription("ISO date with timezone, or none")
          )
          .addStringOption((o) =>
            o
              .setName("deadline")
              .setDescription(
                "Regular sign-up ISO deadline with timezone, or none"
              )
          )
          .addIntegerOption((o) =>
            o
              .setName("capacity")
              .setDescription("Confirmed capacity; 0 means unlimited")
              .setMinValue(0)
          );
        return sub;
      });
    }
    for (const name of [
      "view",
      "preview",
      "open",
      "close",
      "reopen",
      "finish",
      "roster",
      "reserves",
      "export",
      "response",
      "responses",
      "stats",
    ]) {
      this.data.addSubcommand((sub) => {
        sub.setName(name).setDescription(`${name} an event`);
        if (name === "roster")
          sub.addBooleanOption((o) =>
            o
              .setName("unassigned")
              .setDescription("Only confirmed players without a team")
          );
        if (name === "response")
          sub.addUserOption((o) =>
            o
              .setName("player")
              .setDescription("Player whose answers to inspect")
              .setRequired(true)
          );
        if (name === "responses")
          sub
            .addIntegerOption((o) =>
              o
                .setName("question")
                .setDescription("Question number to view (default 1)")
                .setMinValue(1)
            )
            .addIntegerOption((o) =>
              o
                .setName("page")
                .setDescription("Page of entries (default 1)")
                .setMinValue(1)
            );
        sub.addStringOption((o) =>
          o
            .setName("event")
            .setDescription("Event ID (defaults to current)")
            .setAutocomplete(true)
        );
        return sub;
      });
    }
    this.data.addSubcommand((sub) =>
      sub
        .setName("promote")
        .setDescription(
          "Confirm a reserve player and increase capacity if needed"
        )
        .addUserOption((o) =>
          o
            .setName("player")
            .setDescription("Reserve player to confirm")
            .setRequired(true)
        )
        .addStringOption((o) =>
          o
            .setName("event")
            .setDescription("Event ID (defaults to current)")
            .setAutocomplete(true)
        )
    );
    this.data.addSubcommand((sub) =>
      sub
        .setName("delete")
        .setDescription("Permanently delete an unopened draft event")
        .addStringOption((o) =>
          o
            .setName("event")
            .setDescription("Draft event ID to delete")
            .setAutocomplete(true)
            .setRequired(true)
        )
    );
    this.data.addSubcommand((sub) =>
      sub.setName("list").setDescription("List current and historical events")
    );
    this.data.addSubcommand((sub) =>
      sub
        .setName("remind")
        .setDescription(
          "Remind players who started but did not submit the current event form"
        )
    );
    this.data.addSubcommandGroup((group) => {
      group
        .setName("question")
        .setDescription("Configure draft or closed event questions");
      for (const action of ["add", "edit", "remove", "move"]) {
        group.addSubcommand((sub) => {
          sub.setName(action).setDescription(`${action} an event question`);
          if (action !== "add")
            sub.addIntegerOption((o) =>
              o
                .setName("number")
                .setDescription("Question number, starting at 1")
                .setMinValue(1)
                .setRequired(true)
            );
          if (action === "move")
            sub.addIntegerOption((o) =>
              o
                .setName("position")
                .setDescription("New position starting at 1")
                .setMinValue(1)
                .setRequired(true)
            );
          if (action === "add" || action === "edit") {
            sub
              .addStringOption((o) =>
                o
                  .setName("label")
                  .setDescription("Question text")
                  .setMaxLength(200)
                  .setRequired(action === "add")
              )
              .addStringOption((o) =>
                o
                  .setName("type")
                  .setDescription("Answer type")
                  .setRequired(action === "add")
                  .addChoices(
                    { name: "Short text", value: "SHORT_TEXT" },
                    { name: "Long text", value: "LONG_TEXT" },
                    { name: "Single choice", value: "SINGLE_CHOICE" },
                    { name: "Multiple choice", value: "MULTI_CHOICE" }
                  )
              )
              .addBooleanOption((o) =>
                o
                  .setName("required")
                  .setDescription("Require an answer (default true)")
              )
              .addStringOption((o) =>
                o
                  .setName("options")
                  .setDescription(
                    "Choice options separated by |; at most 25, each at most 100 characters"
                  )
                  .setMaxLength(2600)
              );
          }
          return sub.addStringOption((o) =>
            o
              .setName("event")
              .setDescription("Event ID (defaults to current)")
              .setAutocomplete(true)
          );
        });
      }
      return group;
    });
  }

  async handleAutocomplete(i: AutocompleteInteraction): Promise<void> {
    await eventAutocomplete(i);
  }

  async execute(i: ChatInputCommandInteraction): Promise<void> {
    if (!(await PermissionsUtil.isUserAuthorised(i)) || !i.guildId) return;
    const action = i.options.getSubcommand();
    const group = i.options.getSubcommandGroup();
    const privateConfirmation =
      (action === "delete" && !group) ||
      (group === "team" && action === "bulk-assign");
    await i.deferReply(
      privateConfirmation ? { flags: MessageFlags.Ephemeral } : {}
    );
    try {
      const guildId = i.guildId;
      if (action === "remind") {
        await this.respond(i, await remindIncompleteEventSignups(i));
        return;
      }
      const id = i.options.getString("event") ?? undefined;
      // Accept stale global command definitions during Discord propagation.
      if (group === "game") {
        const result = await executeEventGame(
          i,
          await eventService.get(guildId, id)
        );
        if (result !== null) await respondToGameReport(i, result);
        return;
      }
      if (group === "vc") {
        if (!i.guild || (action !== "start" && action !== "end"))
          throw new EventRequestError(
            "Use /event vc start or /event vc end in the event server."
          );
        await this.respond(
          i,
          await moveEventVoice(
            i.guild,
            await eventService.get(guildId, id),
            action
          )
        );
        return;
      }
      if (group === "team" || group === "draft") {
        const event = await eventService.get(guildId, id);
        if (group === "team" && action === "bulk-assign") {
          await showEventBulkPreview(i, event);
          return;
        }
        const result =
          group === "team"
            ? await executeEventTeam(i, event)
            : await executeEventDraft(i, event, this.startDraft);
        if (typeof result === "string") {
          await this.respond(i, result);
        } else {
          await i.editReply({
            embeds: [result[0]],
            allowedMentions: { parse: [] },
          });
          for (const embed of result.slice(1))
            await i.followUp({
              embeds: [embed],
              allowedMentions: { parse: [] },
            });
        }
        return;
      }
      if (action === "list") {
        const events = await eventService.list(guildId);
        await respondToEventSummary(
          i,
          "Events",
          events
            .map(
              (e) =>
                `${eventDisplay(e.title)} — ${eventStatusLabel(e.state)}\nEvent reference: ${e.id}`
            )
            .join("\n\n") || "No events yet."
        );
        return;
      }
      if (
        action === "create" ||
        (action === "edit" && !i.options.getSubcommandGroup())
      ) {
        const patch = {
          ...(i.options.getString("title") !== null
            ? { title: i.options.getString("title", true) }
            : {}),
          ...(i.options.getString("description") !== null
            ? { description: i.options.getString("description", true) }
            : {}),
          ...(i.options.getString("terms") !== null
            ? { terms: i.options.getString("terms", true) }
            : {}),
          ...(i.options.getString("starts-at") !== null
            ? { startsAt: date(i.options.getString("starts-at")) }
            : {}),
          ...(i.options.getString("deadline") !== null
            ? { signupDeadline: date(i.options.getString("deadline")) }
            : {}),
          ...(i.options.getInteger("capacity") !== null
            ? { capacity: i.options.getInteger("capacity") || null }
            : {}),
        };
        const event =
          action === "create"
            ? await eventService.create(guildId, i.user.id, {
                title: i.options.getString("title", true),
                description: i.options.getString("description", true),
                terms: i.options.getString("terms", true),
                ...patch,
              })
            : await eventService.update(
                guildId,
                (await eventService.get(guildId, id)).id,
                patch
              );
        await syncEventDiscord(i.client, guildId);
        await this.respond(
          i,
          `${action === "create" ? "Draft created" : "Event updated"}: **${eventDisplay(event.title)}**.${action === "create" ? ` Choose this event using the event option when configuring it.\nEvent reference: ${event.id}` : ""}`
        );
        return;
      }
      const event = await eventService.get(guildId, id);
      if (action === "delete") {
        if (event.state !== "DRAFT" || event.openedAt)
          throw new EventRequestError(
            "Only unopened draft events can be deleted."
          );
        await i.editReply(eventDeletePrompt(guildId, i.user.id, event));
        return;
      }
      if (i.options.getSubcommandGroup() === "question") {
        const questions = eventQuestions(event);
        const index = (i.options.getInteger("number") ?? 1) - 1;
        if (action !== "add" && !questions[index])
          throw new EventRequestError("Question number does not exist.");
        if (action === "remove") questions.splice(index, 1);
        else if (action === "move") {
          const position = i.options.getInteger("position", true) - 1;
          if (position >= questions.length)
            throw new EventRequestError("Position is outside this form.");
          questions.splice(position, 0, questions.splice(index, 1)[0]);
        } else {
          const previous = action === "edit" ? questions[index] : undefined;
          const q: EventQuestion = {
            id: previous?.id ?? randomUUID(),
            label: i.options.getString("label") ?? previous?.label ?? "",
            type: (i.options.getString("type") ??
              previous?.type ??
              "SHORT_TEXT") as EventQuestion["type"],
            required:
              i.options.getBoolean("required") ?? previous?.required ?? true,
            options:
              i.options
                .getString("options")
                ?.split("|")
                .map((x) => x.trim()) ?? previous?.options,
          };
          if (q.type.endsWith("TEXT")) delete q.options;
          if (action === "add") questions.push(q);
          else questions[index] = q;
        }
        await eventService.setQuestions(guildId, event.id, questions);
        await this.respond(
          i,
          event.state === "CLOSED"
            ? "Questions saved. Use /event preview, then /event reopen when ready."
            : "Questions saved. Use /event preview before opening."
        );
        return;
      }
      if (["open", "close", "reopen", "finish"].includes(action)) {
        if (action === "open") {
          const config = ConfigManager.getConfig();
          const channel = config.channels.eventSignUps
            ? await i.guild!.channels.fetch(config.channels.eventSignUps)
            : null;
          const role = config.roles.eventParticipantRole
            ? await i.guild!.roles.fetch(config.roles.eventParticipantRole)
            : null;
          if (
            !channel ||
            !channel.isTextBased() ||
            !role ||
            role.id === i.guildId ||
            role.managed ||
            !role.editable
          )
            throw new EventRequestError(
              "Configure an event text channel and a participant role the bot can manage before opening."
            );
          await eventService.open(guildId, event.id);
        }
        if (action === "close") await eventService.close(guildId, event.id);
        if (action === "reopen") await eventService.reopen(guildId, event.id);
        if (action === "finish") await eventService.finish(guildId, event.id);
        const reconciled = await syncEventDiscord(i.client, guildId);
        const teams = reconciled.get(guildId);
        await this.respond(
          i,
          action === "finish"
            ? `Event finished.\n${teams ? teamSyncText(teams) : "Team updates are pending. Use /event team sync."}`
            : action === "close"
              ? "Registration is closed."
              : "Registration is open."
        );
        return;
      }
      if (action === "promote") {
        const signup = await eventService.promoteReserve(
          guildId,
          event.id,
          i.options.getUser("player", true).id
        );
        await syncEventDiscord(i.client, guildId);
        await this.respond(
          i,
          `${eventDisplay(signup.minecraftUsername)} is now confirmed for ${eventDisplay(event.title)}.${signup.capacityIncreasedTo !== null ? ` Event capacity increased to ${signup.capacityIncreasedTo}.` : ""}`
        );
        return;
      }
      const rows = await eventService.roster(guildId, event.id);
      if (action === "responses" || action === "stats") {
        const embed =
          action === "responses"
            ? eventResponseGrid(
                event,
                rows,
                i.options.getInteger("question") ?? 1,
                i.options.getInteger("page") ?? 1
              )
            : eventStatsEmbed(event, rows);
        await i.editReply({
          embeds: [embed],
          allowedMentions: { parse: [] },
        });
        return;
      }
      if (action === "export") {
        const teams = await eventTeamService.list(guildId, event.id);
        const csv = eventExportCsv(event, rows, teams);
        await i.editReply({
          content: "Event export (CSV).",
          allowedMentions: { parse: [] },
          files: [
            new AttachmentBuilder(Buffer.from(csv), {
              name: `event-${event.id}.csv`,
            }),
          ],
        });
        return;
      }
      if (action === "reserves") {
        const reserves = rows.filter((row) => row.status === "RESERVE");
        await respondToEventSummary(
          i,
          "Reserve list",
          `**${eventDisplay(event.title)} — Reserves (${reserves.length})**\n${reserves.length ? reserves.map((row, index) => `${index + 1}. ${eventDisplay(row.minecraftUsername)} — <@${row.discordUserId}>`).join("\n") : "No players on the reserve list."}`
        );
        return;
      }
      if (action === "roster") {
        await respondToEventSummary(
          i,
          "Event roster",
          eventRosterText(
            rows,
            await eventTeamService.list(guildId, event.id),
            i.options.getBoolean("unassigned") ?? false
          )
        );
        return;
      }
      if (action === "response") {
        const row = rows.find(
          (r) => r.discordUserId === i.options.getUser("player", true).id
        );
        if (!row)
          throw new EventRequestError(
            "That player has no submission for this event."
          );
        await this.respond(
          i,
          `${eventDisplay(row.minecraftUsername)} — ${eventStatusLabel(row.status)}\nTerms accepted: ${formatTimestamp(row.acceptedTermsAt)}\n${eventQuestions(
            event
          )
            .map(
              (q) =>
                `${eventDisplay(q.label)}: ${eventDisplay(String((row.answers as Record<string, unknown>)[q.id] ?? "(blank)"))}`
            )
            .join("\n")}`
        );
        return;
      }
      const teams = await eventTeamService.list(guildId, event.id);
      const draft = await eventDraftService.getDraft(guildId, event.id);
      await respondToEventSummary(
        i,
        "Event details",
        `${eventDisplay(event.title)} — ${eventStatusLabel(event.state)}\n${eventTeamSummary(event, teams, draft?.draft.status)}Regular sign-ups: ${regularEventSignupOpen({ ...event, state: event.state as "DRAFT" | "OPEN" | "CLOSED" | "FINISHED" }, rows.filter((r) => r.status === "CONFIRMED").length, new Date()) ? "Open" : "Closed"}\n${eventDisplay(event.description)}\nEvent ID: ${event.id}\nStarts: ${event.startsAt ? `<t:${Math.floor(event.startsAt.getTime() / 1000)}:F>` : "Not set"}\nCapacity: ${event.capacity ?? "Unlimited"}\nRegular deadline: ${event.signupDeadline ? `<t:${Math.floor(event.signupDeadline.getTime() / 1000)}:F>` : "None"}\n\nQuestions:\n${eventQuestions(
          event
        )
          .map(
            (q, n) =>
              `${n + 1}. ${eventDisplay(q.label)} (${q.type === "SHORT_TEXT" ? "Short answer" : q.type === "LONG_TEXT" ? "Long answer" : q.type === "SINGLE_CHOICE" ? "Choose one" : "Choose multiple"}, ${q.required ? "required" : "optional"})${q.options ? `\n${q.options.map(eventDisplay).join(" | ")}` : ""}`
          )
          .join("\n")}\n\nTerms:\n${eventDisplay(event.terms)}`
      );
    } catch (error) {
      await this.respond(i, eventRequestMessage(error));
    }
  }
  async handleButtonPress(i: ButtonInteraction): Promise<void> {
    if (i.customId.startsWith(EVENT_BULK_CONTROL))
      await handleEventBulkButton(i);
    else if (i.customId.startsWith(EVENT_DRAFT_CONTROL))
      await handleEventDraftButton(i);
    else await handleEventDeleteButton(i);
  }

  private async respond(i: ChatInputCommandInteraction, text: string) {
    await respondToEvent(i, text);
  }
}
