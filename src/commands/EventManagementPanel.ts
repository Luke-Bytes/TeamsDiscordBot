import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonInteraction,
  ChatInputCommandInteraction,
  GuildMember,
  InteractionEditReplyOptions,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { fetchGuildMember } from "../util/DiscordFailures";
import { PermissionsUtil } from "../util/PermissionsUtil";
import {
  OwnedInteractionSessions,
  type InteractionOwner,
} from "../util/OwnedInteractionSessions";
import { parseInteractionId } from "../util/InteractionRoutes";
import {
  EventRequestError,
  eventRequestMessage,
} from "../logic/EventRequestError";
import {
  eventService,
  eventQuestions,
  type EventQuestion,
} from "../logic/EventService";
import { eventTeamService } from "../logic/EventTeamService";
import { eventDisplay, eventExportCsv } from "./EventPresentation";
import { eventDeletePrompt } from "./EventDeleteConfirmation";
import { EventTeamManagementPanel } from "./EventTeamManagementPanel";
import {
  changeEventQuestion,
  changeEventState,
  eventDate,
  promoteEventReserve,
  saveEventMetadata,
  type EventTransition,
} from "./EventAdminOperations";
import {
  EVENT_MANAGEMENT_NAMESPACE,
  EventManagementViews,
  canEditQuestions,
  questionTypes,
  type Target,
  noMentions,
  reportLabels,
  type EventReport,
} from "./EventManagementPresentation";

type Control =
  | ButtonInteraction
  | StringSelectMenuInteraction
  | ModalSubmitInteraction;
type Entry = ChatInputCommandInteraction | Control;
const transitions: EventTransition[] = ["open", "close", "reopen", "finish"];
const safe = { allowedMentions: noMentions };
function actor(i: Entry): InteractionOwner | undefined {
  if (!i.guildId || !i.guild || i.guild.id !== i.guildId || !i.channelId)
    return;
  return { userId: i.user.id, guildId: i.guildId, channelId: i.channelId };
}
function field(
  id: string,
  label: string,
  max: number,
  value = "",
  paragraph = false,
  required = true
) {
  const input = new TextInputBuilder()
    .setCustomId(id)
    .setLabel(label)
    .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setMaxLength(max)
    .setRequired(required);
  if (value) input.setValue(value);
  return new ActionRowBuilder<TextInputBuilder>().addComponents(input);
}
export class EventManagementPanel {
  private readonly sessions = new OwnedInteractionSessions<Target>();
  private readonly views = new EventManagementViews(this.sessions);
  private readonly teams = new EventTeamManagementPanel((owner, eventId) =>
    this.views.event(owner, eventId)
  );

  isOwnedNavigation(i: ButtonInteraction): boolean {
    if (i.customId.startsWith(`${EVENT_MANAGEMENT_NAMESPACE}team-`))
      return this.teams.isOwnedNavigation(i);
    const owner = actor(i);
    const route = parseInteractionId(i.customId, EVENT_MANAGEMENT_NAMESPACE);
    const target = owner && route && this.sessions.get(route.token, owner);
    return (
      !!target &&
      !!route &&
      ["browser", "event", "report", "questions"].includes(target.kind) &&
      ["prev", "next", "back", "refresh", "q-add"].includes(route.action)
    );
  }

  async open(i: ChatInputCommandInteraction, eventId?: string) {
    const owner = actor(i);
    if (!owner)
      throw new EventRequestError("Use this command in the event server.");
    await i.editReply(
      eventId
        ? await this.views.event(owner, eventId)
        : await this.views.browser(owner, 0)
    );
  }

  private async modal(
    i: ButtonInteraction | StringSelectMenuInteraction,
    owner: InteractionOwner,
    target: Extract<Target, { kind: "metadata" | "schedule" | "question-form" }>
  ) {
    const token = this.sessions.create(owner, target);
    const modal = new ModalBuilder().setCustomId(
      `${EVENT_MANAGEMENT_NAMESPACE}${target.kind}:${token}`
    );
    if (target.kind === "metadata") {
      const event = target.event;
      if (event && !event.openedAt && event.terms.length > 4000)
        throw new EventRequestError(
          "This event has terms longer than Discord's editor permits. Existing terms were not changed."
        );
      modal
        .setTitle(event ? "Edit event details" : "Create event")
        .addComponents(
          field("title", "Event title", 200, event?.title),
          field("description", "Description", 4000, event?.description, true)
        );
      if (!event?.openedAt)
        modal.addComponents(
          field("terms", "Terms and conditions", 4000, event?.terms, true)
        );
    } else if (target.kind === "schedule") {
      const e = target.event;
      modal
        .setTitle("Time and capacity")
        .addComponents(
          field(
            "starts",
            "Start time (ISO with timezone or none)",
            40,
            e.startsAt?.toISOString() ?? "none"
          ),
          field(
            "deadline",
            "Deadline (ISO with timezone or none)",
            40,
            e.signupDeadline?.toISOString() ?? "none"
          ),
          field(
            "capacity",
            "Capacity (0 = unlimited)",
            12,
            String(e.capacity ?? 0)
          )
        );
    } else {
      const q = eventQuestions(target.event).find(
        (q) => q.id === target.questionId
      );
      modal
        .setTitle(q ? "Edit signup question" : "Add signup question")
        .addComponents(
          field("label", "Question text", 200, q?.label, true),
          field(
            "required",
            "Required? (yes or no)",
            3,
            (q?.required ?? target.event.state === "DRAFT") ? "yes" : "no"
          )
        );
      if (target.type.endsWith("CHOICE")) {
        if (q?.options?.some((option) => /[\r\n]/.test(option)))
          throw new EventRequestError(
            "An existing choice contains a line break. Use /event question edit to preserve it."
          );
        modal.addComponents(
          field(
            "options",
            "Choices (one per line, up to 25)",
            2525,
            q?.options?.join("\n"),
            true
          )
        );
      }
    }
    await i.showModal(modal);
  }

  async handle(i: Control): Promise<void> {
    if (i.customId.startsWith(`${EVENT_MANAGEMENT_NAMESPACE}team-`))
      return this.teams.handle(i);
    const owner = actor(i);
    const route = parseInteractionId(i.customId, EVENT_MANAGEMENT_NAMESPACE);
    const target = owner && route && this.sessions.get(route.token, owner);
    if (
      !owner ||
      !route ||
      !target ||
      !PermissionsUtil.hasRole(i.member as GuildMember, "organiserRole")
    ) {
      await i.reply({
        content:
          "This event control expired or you no longer have permission. Reopen /event manage.",
        flags: MessageFlags.Ephemeral,
        ...safe,
      });
      return;
    }
    try {
      // Modals must be the initial acknowledgement. The submit path re-fetches permission.
      const action = route.action;
      const value = i.isStringSelectMenu() ? i.values[0] : undefined;
      if (!i.isModalSubmit()) {
        if (target.kind === "browser" && action === "create")
          return await this.modal(i, owner, {
            kind: "metadata",
            parent: route.token,
          });
        if (
          target.kind === "event" &&
          action === "action" &&
          value === "metadata" &&
          target.event.state !== "FINISHED"
        )
          return await this.modal(i, owner, {
            kind: "metadata",
            event: target.event,
            parent: route.token,
          });
        if (
          target.kind === "event" &&
          action === "action" &&
          value === "schedule" &&
          target.event.state !== "FINISHED"
        )
          return await this.modal(i, owner, {
            kind: "schedule",
            event: target.event,
            parent: route.token,
          });
        if (
          target.kind === "questions" &&
          (action === "q-edit" || action === "question-type")
        ) {
          const q = eventQuestions(target.event).find(
            (q) => q.id === target.questionId
          );
          const type =
            action === "q-edit"
              ? q?.type
              : questionTypes.find((t) => t.value === value)?.value;
          if (!type || (!q && target.questionId !== "new"))
            throw new EventRequestError("Choose a question first.");
          return await this.modal(i, owner, {
            kind: "question-form",
            event: target.event,
            questionId: q?.id,
            type,
            parent: route.token,
          });
        }
      }
      if (i.isModalSubmit() && !i.isFromMessage())
        throw new EventRequestError(
          "This editor is no longer linked to its original panel."
        );
      if (
        i.isButton() &&
        this.isOwnedNavigation(i) &&
        !this.sessions.allowNavigation(route.token, owner)
      )
        throw new EventRequestError("Wait a moment before continuing.");
      // Only one transition from a private editor can proceed. No mutation
      // happens before both actor/target and the fresh organiser check.
      if (!this.sessions.consume(route.token, owner))
        throw new EventRequestError(
          "This control has already been used. Reopen /event manage."
        );
      await i.deferUpdate();
      const member = await fetchGuildMember(i.guild!, i.user.id);
      if (!member || !PermissionsUtil.hasRole(member, "organiserRole"))
        throw new EventRequestError(
          "You no longer have permission to manage events."
        );
      const payload = i.isModalSubmit()
        ? await this.submit(i, owner, target, action)
        : await this.navigate(i, owner, target, action, value);
      try {
        await i.editReply(payload);
      } catch (error) {
        console.warn("[events] Panel response could not be delivered", error);
        await i.followUp({
          content: `${payload.content || "The panel could not be displayed."} Reopen /event manage to inspect the current state before repeating an action.`,
          flags: MessageFlags.Ephemeral,
          ...safe,
        });
      }
    } catch (error) {
      const payload = {
        content: `${eventRequestMessage(error)} Reopen /event manage to inspect the current state.`,
        flags: MessageFlags.Ephemeral as const,
        ...safe,
      };
      if (i.deferred || i.replied) await i.followUp(payload);
      else await i.reply(payload);
    }
  }

  private async submit(
    i: ModalSubmitInteraction,
    owner: InteractionOwner,
    target: Target,
    action: string
  ): Promise<InteractionEditReplyOptions> {
    if (
      target.kind !== action ||
      !["metadata", "schedule", "question-form"].includes(action)
    )
      throw new EventRequestError("This editor is no longer valid.");
    if (
      target.kind !== "metadata" &&
      target.kind !== "schedule" &&
      target.kind !== "question-form"
    )
      throw new EventRequestError("This editor is no longer valid.");
    if (!this.sessions.consume(target.parent, owner))
      throw new EventRequestError(
        "The original panel changed. Reopen the editor."
      );
    const read = (id: string) => i.fields.getTextInputValue(id);
    const context = {
      guildId: owner.guildId,
      guild: i.guild,
      client: i.client,
    };
    if (target.kind === "metadata") {
      const patch = { title: read("title"), description: read("description") };
      const result = target.event
        ? await saveEventMetadata(context, owner.userId, {
            event: target.event,
            expectedRevision: target.event.revision,
            patch: {
              ...patch,
              ...(!target.event.openedAt ? { terms: read("terms") } : {}),
            },
          })
        : await saveEventMetadata(context, owner.userId, {
            input: { ...patch, terms: read("terms") },
          });
      return this.afterSave(
        owner,
        result.event.id,
        `${target.event ? "Event updated." : "Draft created."}${result.warning}`
      );
    }
    if (target.kind === "schedule") {
      const capacity = read("capacity").trim();
      if (!/^\d+$/.test(capacity) || !Number.isSafeInteger(Number(capacity)))
        throw new EventRequestError(
          "Capacity must be a whole number, or zero for unlimited."
        );
      const result = await saveEventMetadata(context, owner.userId, {
        event: target.event,
        expectedRevision: target.event.revision,
        patch: {
          startsAt: eventDate(read("starts")),
          signupDeadline: eventDate(read("deadline")),
          capacity: Number(capacity) || null,
        },
      });
      return this.afterSave(
        owner,
        result.event.id,
        `Event updated.${result.warning}`
      );
    }
    const old = eventQuestions(target.event).find(
      (q) => q.id === target.questionId
    );
    const required = read("required").trim().toLowerCase();
    if (required !== "yes" && required !== "no")
      throw new EventRequestError(
        "Enter yes or no for whether this question is required."
      );
    const question: Omit<EventQuestion, "id"> = {
      label: read("label"),
      type: target.type,
      required: required === "yes",
      options: target.type.endsWith("CHOICE")
        ? read("options")
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
        : undefined,
    };
    const message = await changeEventQuestion(
      owner.guildId,
      target.event,
      old
        ? { action: "edit", id: old.id, patch: question }
        : { action: "add", question }
    );
    return this.afterSave(
      owner,
      target.event.id,
      message,
      old?.id ?? "questions"
    );
  }

  private async afterSave(
    owner: InteractionOwner,
    eventId: string,
    content: string,
    questionId?: string
  ): Promise<InteractionEditReplyOptions> {
    try {
      return questionId === undefined
        ? await this.views.event(owner, eventId, content)
        : await this.views.questions(
            owner,
            eventId,
            questionId === "questions" ? undefined : questionId,
            content
          );
    } catch (error) {
      console.warn("[events] Saved change but panel refresh failed", error);
      return {
        ...safe,
        content: `${content} The panel could not refresh. Reopen /event manage.`,
        embeds: [],
        components: [],
        attachments: [],
      };
    }
  }

  private async navigate(
    i: ButtonInteraction | StringSelectMenuInteraction,
    owner: InteractionOwner,
    target: Target,
    action: string,
    value?: string
  ): Promise<InteractionEditReplyOptions> {
    const context = {
      guildId: owner.guildId,
      guild: i.guild,
      client: i.client,
    };
    if (target.kind === "browser") {
      if (action === "event" && value && target.choices.includes(value))
        return this.views.event(owner, value);
      if (["prev", "next", "refresh"].includes(action))
        return this.views.browser(
          owner,
          target.page + (action === "prev" ? -1 : action === "next" ? 1 : 0)
        );
    } else if (target.kind === "event") {
      const event = target.event;
      if (action === "back") return this.views.browser(owner, 0);
      if (action === "refresh") return this.views.event(owner, event.id);
      if (action === "action" && value) {
        if (value === "teams") return this.teams.open(owner, event.id);
        if (Object.prototype.hasOwnProperty.call(reportLabels, value))
          return this.views.report(owner, event.id, value as EventReport, 0);
        if (value === "questions" && canEditQuestions(event))
          return this.views.questions(owner, event.id);
        if (value === "export") {
          const fresh = await eventService.get(owner.guildId, event.id);
          const [rows, teams] = await Promise.all([
            eventService.roster(owner.guildId, event.id),
            eventTeamService.list(owner.guildId, event.id),
          ]);
          const panel = await this.views.event(
            owner,
            event.id,
            "Event export (CSV)."
          );
          return {
            ...panel,
            files: [
              new AttachmentBuilder(
                Buffer.from(eventExportCsv(fresh, rows, teams)),
                { name: `event-${event.id}.csv` }
              ),
            ],
          };
        }
        if (value === "delete" && event.state === "DRAFT" && !event.openedAt)
          return {
            ...eventDeletePrompt(
              owner.guildId,
              owner.userId,
              event,
              owner.channelId
            ),
            embeds: [],
            attachments: [],
          };
        if (transitions.includes(value as EventTransition)) {
          const valid =
            event.state === "DRAFT"
              ? value === "open"
              : event.state === "OPEN"
                ? ["close", "finish"].includes(value)
                : event.state === "CLOSED" &&
                  ["reopen", "finish"].includes(value);
          if (!valid)
            throw new EventRequestError(
              "This action is not available for the event."
            );
          return this.views.confirm(
            owner,
            { kind: "confirm", event, action: value as EventTransition },
            `${value === "finish" ? "Finish" : value === "open" ? "Open registration for" : value === "close" ? "Close registration for" : "Reopen registration for"} **${eventDisplay(event.title)}**?${value === "finish" ? " This ends the event and queues role/team cleanup." : ""}`
          );
        }
      }
    } else if (target.kind === "report") {
      const { event, report, page, question } = target;
      if (action === "back") return this.views.event(owner, event.id);
      if (["prev", "next", "refresh"].includes(action))
        return this.views.report(
          owner,
          event.id,
          report,
          page + (action === "prev" ? -1 : action === "next" ? 1 : 0),
          question
        );
      if (
        report === "responses" &&
        action === "response-question" &&
        value &&
        /^\d+$/.test(value)
      )
        return this.views.report(owner, event.id, report, 0, Number(value));
      if (report === "reserves" && action === "reserve") {
        const signup = target.reserves.find((row) => row.id === value);
        if (!signup || !["OPEN", "CLOSED"].includes(event.state))
          throw new EventRequestError("Choose an eligible reserve.");
        return this.views.confirm(
          owner,
          { kind: "confirm", event, action: "promote", signup },
          `Confirm **${eventDisplay(signup.minecraftUsername)}** for **${eventDisplay(event.title)}**? This can increase capacity if the event is full.`
        );
      }
    } else if (target.kind === "questions") {
      const event = target.event;
      const questions = eventQuestions(event);
      const q = questions.find((question) => question.id === target.questionId);
      if (action === "back") return this.views.event(owner, event.id);
      if (action === "refresh")
        return this.views.questions(owner, event.id, target.questionId);
      if (
        action === "question" &&
        questions.some((question) => question.id === value)
      )
        return this.views.questions(owner, event.id, value);
      if (action === "q-add" && questions.length < 20)
        return this.views.questions(owner, event.id, "new");
      if (q) {
        if (action === "q-remove")
          return this.views.confirm(
            owner,
            {
              kind: "confirm",
              event,
              action: "remove-question",
              questionId: q.id,
            },
            `Remove the question **${eventDisplay(q.label)}**? Existing answers must remain valid.`
          );
        if (
          action === "q-required" ||
          action === "q-up" ||
          action === "q-down"
        ) {
          const message = await changeEventQuestion(
            owner.guildId,
            event,
            action === "q-required"
              ? { action: "edit", id: q.id, patch: { required: !q.required } }
              : {
                  action: "move",
                  id: q.id,
                  position: questions.indexOf(q) + (action === "q-up" ? -1 : 1),
                }
          );
          return this.afterSave(owner, event.id, message, q.id);
        }
      }
    } else if (target.kind === "confirm") {
      const event = target.event;
      if (action === "cancel")
        return this.views.event(owner, event.id, "Cancelled. No changes made.");
      if (action === "confirm") {
        if (target.action === "promote" && target.signup) {
          const message = await promoteEventReserve(
            context,
            event,
            target.signup.discordUserId,
            { signupId: target.signup.id, revision: event.revision }
          );
          return this.afterSave(owner, event.id, message);
        }
        if (target.action === "remove-question" && target.questionId) {
          const message = await changeEventQuestion(owner.guildId, event, {
            action: "remove",
            id: target.questionId,
          });
          return this.afterSave(owner, event.id, message, "questions");
        }
        if (transitions.includes(target.action as EventTransition)) {
          const message = await changeEventState(
            context,
            event,
            target.action as EventTransition,
            event.revision
          );
          return this.afterSave(owner, event.id, message);
        }
      }
    }
    throw new EventRequestError(
      "This action is no longer available. Reopen /event manage."
    );
  }
}
