import type { EventSignup, StandaloneEvent } from "@prisma/client";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} from "discord.js";
import {
  eventQuestions,
  eventService,
  type EventQuestionType,
} from "../logic/EventService";
import { eventTeamService } from "../logic/EventTeamService";
import { EventRequestError } from "../logic/EventRequestError";
import type {
  OwnedInteractionSessions,
  InteractionOwner,
} from "../util/OwnedInteractionSessions";
import type { EventTransition } from "./EventAdminOperations";
import type { InteractionEditReplyOptions } from "discord.js";
import {
  regularEventSignupOpen,
  type EventLifecycle,
} from "../logic/EventPolicy";
import {
  eventStatusLabel,
  presentationColour,
} from "../util/DiscordPresentation";
import {
  eventDisplay,
  eventPages,
  eventRosterText,
  eventTeamAssignments,
  eventResponseGrid,
  RESPONSE_PAGE_SIZE,
  eventStatsEmbed,
} from "./EventPresentation";

export const EVENT_MANAGEMENT_NAMESPACE = "ux:ev:" as const;
export const EVENT_MANAGEMENT_BUTTONS = [
  "back",
  "refresh",
  "prev",
  "next",
  "create",
  "confirm",
  "cancel",
  "q-add",
  "q-edit",
  "q-required",
  "q-up",
  "q-down",
  "q-remove",
] as const;
export const EVENT_MANAGEMENT_SELECTS = [
  "event",
  "action",
  "question",
  "question-type",
  "reserve",
  "response-question",
] as const;
export const EVENT_MANAGEMENT_MODALS = [
  "metadata",
  "schedule",
  "question-form",
] as const;
export function managementRoutes(actions: readonly string[]) {
  return actions.map((action) => `${EVENT_MANAGEMENT_NAMESPACE}${action}:`);
}

export const noMentions = { parse: [] as [] };
export function managementButton(
  token: string,
  action: string,
  label: string,
  style = ButtonStyle.Secondary
) {
  return new ButtonBuilder()
    .setCustomId(`${EVENT_MANAGEMENT_NAMESPACE}${action}:${token}`)
    .setLabel(label)
    .setStyle(style);
}
export function managementSelect(
  token: string,
  action: string,
  placeholder: string,
  options: {
    label: string;
    value: string;
    description?: string;
    default?: boolean;
  }[]
) {
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`${EVENT_MANAGEMENT_NAMESPACE}${action}:${token}`)
      .setPlaceholder(placeholder)
      .addOptions(options)
  );
}
export function managementRow(...buttons: ButtonBuilder[]) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
}

type Teams = Parameters<typeof eventTeamAssignments>[0];

export function eventManagementEmbed(
  event: StandaloneEvent,
  rows: EventSignup[],
  teams: Teams
) {
  const confirmed = rows.filter((row) => row.status === "CONFIRMED");
  const reserves = rows.filter((row) => row.status === "RESERVE");
  const assigned = eventTeamAssignments(teams);
  const registrationOpen = regularEventSignupOpen(
    { ...event, state: event.state as EventLifecycle },
    confirmed.length,
    new Date()
  );
  const timestamp = (date: Date | null) =>
    date ? `<t:${Math.floor(date.getTime() / 1000)}:F>` : "Not set";
  return new EmbedBuilder()
    .setTitle(eventDisplay(event.title).slice(0, 256))
    .setColor(presentationColour.information)
    .setDescription(
      `${eventStatusLabel(event.state)} · Regular registration ${registrationOpen ? "open" : "closed"}\nChoose a section or action below.`
    )
    .addFields(
      { name: "Starts", value: timestamp(event.startsAt), inline: true },
      {
        name: "Regular deadline",
        value: timestamp(event.signupDeadline),
        inline: true,
      },
      {
        name: "Capacity",
        value: event.capacity === null ? "Unlimited" : String(event.capacity),
        inline: true,
      },
      { name: "Confirmed", value: String(confirmed.length), inline: true },
      { name: "Reserves", value: String(reserves.length), inline: true },
      {
        name: "Unassigned",
        value: String(confirmed.filter((row) => !assigned.has(row.id)).length),
        inline: true,
      },
      {
        name: "Questions",
        value: String(eventQuestions(event).length),
        inline: true,
      },
      { name: "Teams", value: String(teams.length), inline: true }
    );
}

export type EventReport =
  | "roster"
  | "reserves"
  | "unassigned"
  | "responses"
  | "stats"
  | "preview";
export const reportLabels: Record<EventReport, string> = {
  roster: "Roster",
  reserves: "Reserve list",
  unassigned: "Unassigned players",
  responses: "Application responses",
  stats: "Statistics",
  preview: "Signup preview",
};
function eventReportPages(
  event: StandaloneEvent,
  rows: EventSignup[],
  teams: Teams,
  report: Exclude<EventReport, "responses" | "reserves">
) {
  if (report === "stats") return [eventStatsEmbed(event, rows)];
  const questions = eventQuestions(event);
  const text =
    report === "preview"
      ? `${eventDisplay(event.description)}\n\nQuestions:\n${questions.map((q, i) => `${i + 1}. ${eventDisplay(q.label)} (${q.type === "SHORT_TEXT" ? "Short answer" : q.type === "LONG_TEXT" ? "Long answer" : q.type === "SINGLE_CHOICE" ? "Choose one" : "Choose multiple"}, ${q.required ? "required" : "optional"})${q.options ? `\n${q.options.map(eventDisplay).join(" · ")}` : ""}`).join("\n\n") || "No questions."}\n\nTerms:\n${eventDisplay(event.terms)}`
      : eventRosterText(rows, teams, report === "unassigned");
  const pages = eventPages(text, 3500);
  return pages.map((description, index) =>
    new EmbedBuilder()
      .setTitle(reportLabels[report])
      .setColor(presentationColour.information)
      .setDescription(description)
      .setFooter({ text: `Page ${index + 1}/${pages.length}` })
  );
}

export type Target =
  | { kind: "browser"; page: number; choices: string[] }
  | { kind: "event"; event: StandaloneEvent }
  | {
      kind: "report";
      event: StandaloneEvent;
      report: EventReport;
      page: number;
      question: number;
      reserves: EventSignup[];
    }
  | { kind: "questions"; event: StandaloneEvent; questionId?: string }
  | { kind: "metadata"; event?: StandaloneEvent; parent: string }
  | { kind: "schedule"; event: StandaloneEvent; parent: string }
  | {
      kind: "question-form";
      event: StandaloneEvent;
      questionId?: string;
      type: EventQuestionType;
      parent: string;
    }
  | {
      kind: "confirm";
      event: StandaloneEvent;
      action: EventTransition | "remove-question" | "promote";
      questionId?: string;
      signup?: EventSignup;
    };

export const questionTypes: { label: string; value: EventQuestionType }[] = [
  { label: "Short answer", value: "SHORT_TEXT" },
  { label: "Long answer", value: "LONG_TEXT" },
  { label: "Choose one", value: "SINGLE_CHOICE" },
  { label: "Choose multiple", value: "MULTI_CHOICE" },
];

const pageSize = 20;
const safe = { allowedMentions: noMentions };
function pageButtons(token: string, page: number, count: number, back = true) {
  return managementRow(
    managementButton(token, "prev", "Previous").setDisabled(page === 0),
    managementButton(token, "next", "Next").setDisabled(page >= count - 1),
    managementButton(
      token,
      back ? "back" : "create",
      back ? "Back" : "Create event"
    ),
    managementButton(token, "refresh", "Refresh")
  );
}
export function canEditQuestions(event: StandaloneEvent) {
  return event.state === "DRAFT" || event.state === "CLOSED";
}

export class EventManagementViews {
  constructor(private readonly sessions: OwnedInteractionSessions<Target>) {}
  async browser(
    owner: InteractionOwner,
    page: number
  ): Promise<InteractionEditReplyOptions> {
    const events = await eventService.list(owner.guildId);
    const count = Math.max(1, Math.ceil(events.length / pageSize));
    page = Math.max(0, Math.min(page, count - 1));
    const shown = events.slice(page * pageSize, (page + 1) * pageSize);
    const token = this.sessions.create(owner, {
      kind: "browser",
      page,
      choices: shown.map((e) => e.id),
    });
    return {
      ...safe,
      content: "",
      attachments: [],
      embeds: [
        new EmbedBuilder()
          .setTitle("Manage standalone events")
          .setColor(presentationColour.information)
          .setDescription(
            events.length
              ? "Choose an event to manage, or create a new draft."
              : "No events yet. Create an event to get started."
          )
          .setFooter({
            text: `Page ${page + 1}/${count} · ${events.length} events`,
          }),
      ],
      components: [
        ...(shown.length
          ? [
              managementSelect(
                token,
                "event",
                "Choose an event",
                shown.map((e) => ({
                  label: e.title.slice(0, 100),
                  value: e.id,
                  description: eventStatusLabel(e.state),
                }))
              ),
            ]
          : []),
        pageButtons(token, page, count, false),
      ],
    };
  }

  async event(
    owner: InteractionOwner,
    eventId: string,
    content = ""
  ): Promise<InteractionEditReplyOptions> {
    const event = await eventService.get(owner.guildId, eventId);
    const [rows, teams] = await Promise.all([
      eventService.roster(owner.guildId, event.id),
      eventTeamService.list(owner.guildId, event.id),
    ]);
    const token = this.sessions.create(owner, { kind: "event", event });
    const actions = Object.entries(reportLabels).map(([value, label]) => ({
      value,
      label,
    }));
    actions.push(
      { label: "Export responses (CSV)", value: "export" },
      { label: "Event teams, resources and voice", value: "teams" }
    );
    if (event.state !== "FINISHED") {
      actions.push(
        { label: "Edit event details", value: "metadata" },
        { label: "Edit time and capacity", value: "schedule" }
      );
      if (canEditQuestions(event))
        actions.push({ label: "Manage questions", value: "questions" });
      if (event.state === "DRAFT")
        actions.push(
          { label: "Open registration", value: "open" },
          { label: "Delete draft", value: "delete" }
        );
      else {
        actions.push(
          {
            label:
              event.state === "OPEN"
                ? "Close registration"
                : "Reopen registration",
            value: event.state === "OPEN" ? "close" : "reopen",
          },
          { label: "Finish event", value: "finish" }
        );
      }
    }
    return {
      ...safe,
      content,
      attachments: [],
      embeds: [eventManagementEmbed(event, rows, teams)],
      components: [
        managementSelect(
          token,
          "action",
          "Choose a section or action",
          actions
        ),
        managementRow(
          managementButton(token, "back", "All events"),
          managementButton(token, "refresh", "Refresh")
        ),
      ],
    };
  }

  async report(
    owner: InteractionOwner,
    eventId: string,
    report: EventReport,
    page: number,
    question = 1
  ): Promise<InteractionEditReplyOptions> {
    const event = await eventService.get(owner.guildId, eventId);
    const [rows, teams] = await Promise.all([
      eventService.roster(owner.guildId, event.id),
      eventTeamService.list(owner.guildId, event.id),
    ]);
    const questions = eventQuestions(event);
    question = Math.max(1, Math.min(question, Math.max(1, questions.length)));
    const reserves = rows.filter((row) => row.status === "RESERVE");
    const pages =
      report === "reserves" || report === "responses"
        ? []
        : eventReportPages(event, rows, teams, report);
    const count =
      report === "reserves"
        ? Math.max(1, Math.ceil(reserves.length / 15))
        : report === "responses"
          ? Math.max(1, Math.ceil(rows.length / RESPONSE_PAGE_SIZE))
          : pages.length;
    page = Math.max(0, Math.min(page, count - 1));
    const shown =
      report === "reserves" ? reserves.slice(page * 15, (page + 1) * 15) : [];
    const token = this.sessions.create(owner, {
      kind: "report",
      event,
      report,
      page,
      question,
      reserves: shown,
    });
    const components: Array<
      NonNullable<InteractionEditReplyOptions["components"]>[number]
    > = [pageButtons(token, page, count)];
    if (
      report === "reserves" &&
      shown.length &&
      ["OPEN", "CLOSED"].includes(event.state)
    )
      components.unshift(
        managementSelect(
          token,
          "reserve",
          "Select a reserve to promote",
          shown.map((row) => ({
            label: row.minecraftUsername.slice(0, 100),
            value: row.id,
          }))
        )
      );
    if (report === "responses" && questions.length)
      components.unshift(
        managementSelect(
          token,
          "response-question",
          "Choose a question",
          questions.map((q, index) => ({
            label: q.label.slice(0, 100),
            value: String(index + 1),
            default: question === index + 1,
          }))
        )
      );
    const embed =
      report === "reserves"
        ? new EmbedBuilder()
            .setTitle(`Reserve list (${reserves.length})`)
            .setColor(presentationColour.information)
            .setDescription(
              shown
                .map(
                  (row, index) =>
                    `${page * 15 + index + 1}. ${eventDisplay(row.minecraftUsername)} — <@${row.discordUserId}>`
                )
                .join("\n") || "No players on the reserve list."
            )
            .setFooter({ text: `Page ${page + 1}/${count}` })
        : report === "responses"
          ? eventResponseGrid(event, rows, question, page + 1)
          : pages[page];
    return {
      ...safe,
      content: "",
      attachments: [],
      embeds: [embed],
      components,
    };
  }

  async questions(
    owner: InteractionOwner,
    eventId: string,
    questionId?: string,
    content = ""
  ): Promise<InteractionEditReplyOptions> {
    const event = await eventService.get(owner.guildId, eventId);
    if (!canEditQuestions(event))
      throw new EventRequestError(
        "Close registration before editing questions."
      );
    const questions = eventQuestions(event);
    const selected = questions.find((q) => q.id === questionId);
    const token = this.sessions.create(owner, {
      kind: "questions",
      event,
      questionId,
    });
    const components: Array<
      NonNullable<InteractionEditReplyOptions["components"]>[number]
    > = [];
    if (questions.length)
      components.push(
        managementSelect(
          token,
          "question",
          "Choose a question",
          questions.map((q, index) => ({
            label: `${index + 1}. ${q.label}`.slice(0, 100),
            value: q.id,
            default: q.id === questionId,
          }))
        )
      );
    if (selected || questionId === "new")
      components.push(
        managementSelect(
          token,
          "question-type",
          selected
            ? "Change question type"
            : "Choose a type for the new question",
          questionTypes.map((t) => ({
            ...t,
            default: t.value === selected?.type,
          }))
        )
      );
    if (selected) {
      const index = questions.indexOf(selected);
      components.push(
        managementRow(
          managementButton(
            token,
            "q-edit",
            "Edit question",
            ButtonStyle.Primary
          ),
          managementButton(
            token,
            "q-required",
            selected.required ? "Make optional" : "Make required"
          ),
          managementButton(token, "q-up", "Move up").setDisabled(index === 0),
          managementButton(token, "q-down", "Move down").setDisabled(
            index === questions.length - 1
          ),
          managementButton(token, "q-remove", "Remove", ButtonStyle.Danger)
        )
      );
    }
    components.push(
      managementRow(
        managementButton(token, "q-add", "Add question").setDisabled(
          questions.length >= 20
        ),
        managementButton(token, "back", "Back"),
        managementButton(token, "refresh", "Refresh")
      )
    );
    return {
      ...safe,
      content,
      attachments: [],
      embeds: [
        new EmbedBuilder()
          .setTitle("Signup questions")
          .setColor(presentationColour.information)
          .setDescription(
            selected
              ? `${eventDisplay(selected.label)}\n${questionTypes.find((t) => t.value === selected.type)?.label} · ${selected.required ? "Required" : "Optional"}${selected.options ? `\n\n${selected.options.map(eventDisplay).join("\n").slice(0, 3000)}` : ""}`
              : questionId === "new"
                ? "Choose an answer type to add a question."
                : `${questions.length} questions. Select one to edit it, or add a new one.`
          ),
      ],
      components,
    };
  }

  confirm(
    owner: InteractionOwner,
    target: Extract<Target, { kind: "confirm" }>,
    message: string
  ): InteractionEditReplyOptions {
    const token = this.sessions.create(owner, target);
    return {
      ...safe,
      content: message,
      embeds: [],
      attachments: [],
      components: [
        managementRow(
          managementButton(token, "confirm", "Confirm", ButtonStyle.Danger),
          managementButton(token, "cancel", "Cancel")
        ),
      ],
    };
  }
}
