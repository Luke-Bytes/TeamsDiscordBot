import {
  EventRequestError,
  EventUsernameRequired,
  eventRequestMessage,
} from "../logic/EventRequestError";
import { randomUUID } from "crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChannelType,
  ChatInputCommandInteraction,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { Command } from "./CommandInterface";
import { ConfigManager } from "../ConfigManager";
import {
  eventService,
  eventQuestions,
  EventAnswers,
  EventQuestion,
} from "../logic/EventService";
import {
  eventDisplay,
  eventPages,
  eventTeamAssignments,
  eventTeamAssignmentText,
} from "./EventPresentation";
import { eventTeamService } from "../logic/EventTeamService";
import { eventStatusLabel } from "../util/DiscordPresentation";
import { reservedResource } from "../logic/EventTeamDiscordResources";
import {
  EVENT_DRAFT_DISCLOSURE_VERSION,
  EVENT_DRAFT_DISCLOSURE_NOTICE,
} from "../logic/EventDraftDisclosure";
import { syncEventDiscord } from "../logic/EventDiscordSync";
import { regularEventSignupOpen, EventLifecycle } from "../logic/EventPolicy";
import { OwnedInteractionSessions } from "../util/OwnedInteractionSessions";
import { parseInteractionId } from "../util/InteractionRoutes";
import {
  applicationControls,
  eventSignupControls,
  parseSignupControl,
  SIGN_CONFIRM_ROUTES,
  SIGN_NAMESPACE,
  SIGN_PUBLIC_ROUTES,
  withdrawalControls,
} from "./EventSignupControls";

type EventRecord = Awaited<ReturnType<typeof eventService.get>>;
type Session = {
  id: string;
  userId: string;
  guildId: string;
  channelId: string;
  event: EventRecord;
  questions: EventQuestion[];
  answers: EventAnswers;
  username?: string;
  minecraftUUID: string;
  identityWasLinked: boolean;
  index: number;
  reviewPage: number;
  expires: number;
  lastInteractionAt?: number;
  editing: boolean;
  reserveApplication: boolean;
  expectedSignupUpdatedAt?: Date;
};
type Component =
  | ButtonInteraction
  | StringSelectMenuInteraction
  | ModalSubmitInteraction;

export default class SignCommand implements Command {
  name = "sign";
  description = "Sign up for the current standalone event.";
  readonly interactionNamespace = SIGN_NAMESPACE;
  recoveryIndependentIds = [...SIGN_PUBLIC_ROUTES, ...SIGN_CONFIRM_ROUTES];
  buttonIds = ["sign_", ...this.recoveryIndependentIds];
  selectMenuIds = ["sign_"];
  modalIds = ["sign_"];
  data = new SlashCommandBuilder()
    .setName(this.name)
    .setDescription(this.description)
    .addSubcommand((s) =>
      s
        .setName("up")
        .setDescription("Apply for the current event")
        .addStringOption((o) =>
          o
            .setName("minecraft-username")
            .setDescription("Required if you have not registered before")
            .setMaxLength(16)
        )
    )
    .addSubcommand((s) =>
      s.setName("edit").setDescription("Edit your current event answers")
    )
    .addSubcommand((s) =>
      s
        .setName("view")
        .setDescription("Privately view your current application")
    )
    .addSubcommand((s) =>
      s.setName("withdraw").setDescription("Withdraw your current application")
    );
  private sessions = new Map<string, Session>();
  private withdrawals = new OwnedInteractionSessions<{
    eventId: string;
    signupId: string;
    updatedAt: Date;
  }>();
  private usernamePrompts = new Map<
    string,
    {
      userId: string;
      guildId: string;
      channelId: string;
      eventId: string;
      expires: number;
    }
  >();

  async execute(i: ChatInputCommandInteraction): Promise<void> {
    if (
      !i.guildId ||
      i.channelId !== ConfigManager.getConfig().channels.eventSignUps
    ) {
      await i.reply({
        content: "Use this command in the configured event sign-up channel.",
      });
      return;
    }
    // Preserve the legacy public acknowledgement and private follow-ups.
    await i.deferReply();
    await this.openApplication(
      i,
      i.guildId,
      i.options.getSubcommand(),
      undefined,
      i.options.getSubcommand() === "up"
        ? (i.options.getString("minecraft-username") ?? undefined)
        : undefined
    );
  }

  private async openApplication(
    i: ChatInputCommandInteraction | ButtonInteraction,
    guildId: string,
    action: string,
    eventId?: string,
    username?: string
  ): Promise<void> {
    const privateEntry = eventId !== undefined;
    try {
      const event = await eventService.get(guildId, eventId);
      if (eventId !== undefined && event.id !== eventId)
        throw new EventRequestError("This event is unavailable.");
      const roster = await eventService.roster(guildId, event.id);
      const row = roster.find((r) => r.discordUserId === i.user.id);
      if (action === "view") {
        if (!row) {
          if (!privateEntry)
            throw new EventRequestError("You have not applied for this event.");
          await i.editReply({
            content: `You have not applied for ${eventDisplay(event.title)}.`,
            components: ["OPEN", "CLOSED"].includes(event.state)
              ? [eventSignupControls(event.id)]
              : [],
            allowedMentions: { parse: [] },
          });
          return;
        }
        const teams = await eventTeamService.list(guildId, event.id);
        const assignment = eventTeamAssignments(teams).get(row.id);
        const teamLine = teams.length
          ? `\nTeam: ${assignment ? eventTeamAssignmentText(assignment) : "Unassigned"}`
          : "";
        const text = `${eventDisplay(event.title)} — ${eventStatusLabel(row.status)}\nMinecraft: ${eventDisplay(row.minecraftUsername)}${teamLine}\n${eventQuestions(
          event
        )
          .map(
            (q) =>
              `${eventDisplay(q.label)}: ${eventDisplay(String((row.answers as EventAnswers)[q.id] ?? "(blank)"))}`
          )
          .join("\n")}`;
        const pages = eventPages(text);
        if (privateEntry) {
          const editable =
            ["OPEN", "CLOSED"].includes(event.state) &&
            row.status !== "WITHDRAWN";
          await i.editReply({
            content: pages[0],
            components: editable
              ? applicationControls(event.id, true)
              : row.status === "WITHDRAWN" &&
                  ["OPEN", "CLOSED"].includes(event.state)
                ? [eventSignupControls(event.id)]
                : [],
            allowedMentions: { parse: [] },
          });
        } else {
          await i.editReply({
            content: "Your event application was sent to you privately.",
            allowedMentions: { parse: [] },
          });
        }
        for (const content of privateEntry ? pages.slice(1) : pages)
          await i.followUp({
            content,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
        return;
      }
      if (
        !["OPEN", "CLOSED"].includes(event.state) ||
        (privateEntry && (await eventService.get(guildId)).id !== event.id)
      )
        throw new EventRequestError(
          "This event is no longer accepting changes."
        );
      if (action === "withdraw") {
        if (!row || row.status === "WITHDRAWN")
          throw new EventRequestError("You do not have an active application.");
        if (privateEntry) {
          const token = this.withdrawals.create(
            { userId: i.user.id, guildId, channelId: i.channelId },
            { eventId: event.id, signupId: row.id, updatedAt: row.updatedAt }
          );
          await i.editReply({
            content: `Withdraw your application for **${eventDisplay(event.title)}**? Your team assignment will be removed and your place may be offered to a reserve.`,
            components: [withdrawalControls(token)],
            allowedMentions: { parse: [] },
          });
          return;
        }
        await this.withdrawApplication(i, guildId, event, row);
        return;
      }
      if (action === "edit" && (!row || row.status === "WITHDRAWN"))
        throw new EventRequestError("Use /sign up to apply first.");
      if (action === "up" && row && row.status !== "WITHDRAWN") {
        if (privateEntry) {
          await i.editReply({
            content:
              "You have already applied. Use My application to review it, or edit your answers.",
            components: [
              ...applicationControls(event.id, true),
              eventSignupControls(event.id),
            ],
            allowedMentions: { parse: [] },
          });
          return;
        }
        throw new EventRequestError(
          "You have already applied. Use /sign edit to correct your answers."
        );
      }
      let identity: Awaited<ReturnType<typeof eventService.identity>>;
      try {
        identity = await eventService.identity(
          i.user.id,
          action === "up" ? username : undefined
        );
      } catch (error) {
        if (!(error instanceof EventUsernameRequired) || action !== "up")
          throw error;
        for (const [key, prompt] of this.usernamePrompts)
          if (prompt.expires < Date.now() || prompt.userId === i.user.id)
            this.usernamePrompts.delete(key);
        const token = randomUUID();
        this.usernamePrompts.set(token, {
          userId: i.user.id,
          guildId,
          channelId: i.channelId,
          eventId: event.id,
          expires: Date.now() + 30 * 60_000,
        });
        const prompt = {
          content:
            "Enter your Minecraft IGN to continue signing up. Your account will be linked when you submit the event form.",
          components: [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setCustomId(`sign_ign:${token}`)
                .setLabel("Enter Minecraft IGN")
                .setStyle(ButtonStyle.Primary)
            ),
          ],
          allowedMentions: { parse: [] as [] },
        };
        if (privateEntry) {
          await i.editReply(prompt);
        } else {
          await i.editReply({
            content:
              "You'll need to link your Minecraft username first. Check your private prompt, or use /sign up with the minecraft-username option.",
            allowedMentions: { parse: [] },
          });
          await i.followUp({ ...prompt, flags: MessageFlags.Ephemeral });
        }
        return;
      }
      const session = this.createSession(
        i.user.id,
        guildId,
        i.channelId,
        event,
        roster,
        row,
        action === "edit",
        identity
      );
      if (privateEntry) {
        await i.editReply(this.page(session));
      } else {
        await i.editReply({
          content:
            action === "edit"
              ? "Application editing opened. Check your private form to continue."
              : "Complete your private form to sign up.",
          allowedMentions: { parse: [] },
        });
        await i.followUp({
          ...this.page(session),
          flags: MessageFlags.Ephemeral,
        });
      }
    } catch (error) {
      await i.editReply({
        content: eventRequestMessage(error),
        allowedMentions: { parse: [] },
      });
    }
  }

  private async withdrawApplication(
    i: ChatInputCommandInteraction | ButtonInteraction,
    guildId: string,
    event: EventRecord,
    row: Awaited<ReturnType<typeof eventService.roster>>[number],
    expected?: { signupId: string; updatedAt: Date }
  ): Promise<void> {
    const withdrawn = await eventService.withdraw(
      guildId,
      event.id,
      i.user.id,
      expected
    );
    let notificationFailed = false;
    if (withdrawn.withdrawnTeam) {
      try {
        const channel = reservedResource(withdrawn.withdrawnTeam)
          ? null
          : await i.guild?.channels.fetch(withdrawn.withdrawnTeam);
        if (
          !channel ||
          channel.type !== ChannelType.GuildText ||
          channel.guild.id !== guildId
        )
          throw new Error("Event team text channel unavailable");
        await channel.send({
          content: `**${eventDisplay(row.minecraftUsername)}** has withdrawn from the event. You'll need to find a replacement if they were playing.`,
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        console.warn(
          "[events] Withdrawal saved but team notification failed",
          error
        );
        notificationFailed = true;
      }
    }
    let syncPending = false;
    try {
      const results = await syncEventDiscord(i.client, guildId);
      syncPending = results.get(guildId)?.complete !== true;
    } catch (error) {
      console.warn(
        "[events] Withdrawal saved but reconciliation failed",
        error
      );
      syncPending = true;
    }
    await i.editReply({
      content: `<@${i.user.id}> has withdrawn from ${eventDisplay(event.title)}.${notificationFailed ? " I couldn't notify their team channel; please let the team know." : ""}${syncPending ? " Role and team updates may still be pending; ask an organiser to check /event team sync if needed." : ""}`,
      components: [],
      allowedMentions: { parse: [] },
    });
  }

  private async handleSignupControl(i: ButtonInteraction): Promise<void> {
    if (
      !i.guildId ||
      i.channelId !== ConfigManager.getConfig().channels.eventSignUps
    )
      throw new EventRequestError("Use the event sign-up channel.");
    const owner = {
      userId: i.user.id,
      guildId: i.guildId,
      channelId: i.channelId,
    };
    const target = parseSignupControl(i.customId);
    if (target) {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      // The advertised target is required even if the guild's current event changes.
      await this.openApplication(i, i.guildId, target.action, target.eventId);
      return;
    }
    const parsed = parseInteractionId(i.customId, SIGN_NAMESPACE);
    if (!parsed || !["confirm", "cancel"].includes(parsed.action))
      throw new EventRequestError(
        "This control is unavailable. Reopen your application."
      );
    const confirmation = this.withdrawals.consume(parsed.token, owner);
    if (!confirmation)
      throw new EventRequestError(
        "This confirmation expired or belongs to another user."
      );
    if (parsed.action === "cancel") {
      await i.update({
        content: "Withdrawal cancelled.",
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }
    await i.deferUpdate();
    const event = await eventService.get(i.guildId, confirmation.eventId);
    if (event.id !== confirmation.eventId)
      throw new EventRequestError("This event is unavailable.");
    const row = (await eventService.roster(i.guildId, event.id)).find(
      (signup) =>
        signup.discordUserId === i.user.id &&
        signup.id === confirmation.signupId
    );
    if (!row)
      throw new EventRequestError("Your application changed. Reopen it.");
    await this.withdrawApplication(i, i.guildId, event, row, confirmation);
  }

  private createSession(
    userId: string,
    guildId: string,
    channelId: string,
    event: EventRecord,
    roster: Awaited<ReturnType<typeof eventService.roster>>,
    row: Awaited<ReturnType<typeof eventService.roster>>[number] | undefined,
    editing: boolean,
    identity: Awaited<ReturnType<typeof eventService.identity>>
  ): Session {
    for (const [key, prompt] of this.usernamePrompts)
      if (prompt.expires < Date.now() || prompt.userId === userId)
        this.usernamePrompts.delete(key);
    for (const [key, session] of this.sessions)
      if (session.expires < Date.now() || session.userId === userId)
        this.sessions.delete(key);
    const session: Session = {
      id: randomUUID(),
      userId,
      guildId,
      channelId,
      event,
      questions: eventQuestions(event),
      answers:
        row && row.status !== "WITHDRAWN"
          ? { ...(row.answers as EventAnswers) }
          : {},
      username: identity.username,
      minecraftUUID: identity.uuid,
      identityWasLinked: identity.linked === true,
      index: 0,
      reviewPage: 0,
      expires: Date.now() + 30 * 60_000,
      editing,
      reserveApplication:
        !editing &&
        !regularEventSignupOpen(
          { ...event, state: event.state as EventLifecycle },
          roster.filter((r) => r.status === "CONFIRMED").length,
          new Date()
        ),
      expectedSignupUpdatedAt: row?.updatedAt,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  private usernamePrompt(i: ButtonInteraction | ModalSubmitInteraction) {
    const token = i.customId.split(":")[1];
    const prompt = this.usernamePrompts.get(token);
    if (
      !prompt ||
      prompt.expires < Date.now() ||
      prompt.userId !== i.user.id ||
      prompt.guildId !== i.guildId ||
      prompt.channelId !== i.channelId ||
      i.channelId !== ConfigManager.getConfig().channels.eventSignUps
    )
      throw new EventRequestError(
        "This sign-up prompt has expired. Use /sign up again."
      );
    return { token, prompt };
  }

  private async session(i: Component): Promise<Session | undefined> {
    const id = i.customId.split(":")[1];
    const s = this.sessions.get(id);
    if (
      !s ||
      s.expires < Date.now() ||
      s.userId !== i.user.id ||
      s.guildId !== i.guildId ||
      s.channelId !== i.channelId ||
      s.channelId !== ConfigManager.getConfig().channels.eventSignUps
    ) {
      await i.reply({
        content:
          "This form expired or belongs to another user. Start again with /sign up or /sign edit.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (s.lastInteractionAt && Date.now() - s.lastInteractionAt < 250) {
      await i.reply({
        content: "Please wait a moment before continuing.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    s.lastInteractionAt = Date.now();
    const current = await eventService.get(s.guildId);
    if (this.sessions.get(id) !== s || s.expires < Date.now()) {
      await i.reply({
        content:
          "This form is no longer active. Check /sign view or reopen the form.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (
      current.id !== s.event.id ||
      current.formRevision !== s.event.formRevision ||
      current.state === "FINISHED" ||
      current.state === "DRAFT"
    ) {
      this.sessions.delete(id);
      await i.reply({
        content: "This event form is no longer active. Start again.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    return s;
  }
  private button(
    s: Session,
    action: string,
    label: string,
    style = ButtonStyle.Secondary
  ) {
    return new ButtonBuilder()
      .setCustomId(`sign_${action}:${s.id}`)
      .setLabel(label)
      .setStyle(style);
  }
  private review(s: Session): string[] {
    const pages = eventPages(
      `Review your application for ${eventDisplay(s.event.title)}\nMinecraft: ${eventDisplay(s.username ?? "")}\n\n${s.questions.map((q) => `${eventDisplay(q.label)}: ${eventDisplay(String(s.answers[q.id] ?? "(blank)"))}`).join("\n\n")}\n\nTerms you must agree to:\n${eventDisplay(s.event.terms)}\n\nRegular sign-ups may be closed or full. Submission may place you on the reserve list; reserves are promoted automatically in order until the event finishes.`,
      1600
    );
    // Keep the full disclosure on the exact page containing Agree & submit.
    const notice = `\n\n${EVENT_DRAFT_DISCLOSURE_NOTICE}`;
    const last = pages.length - 1;
    if (pages[last].length + notice.length <= 1600) pages[last] += notice;
    else pages.push(EVENT_DRAFT_DISCLOSURE_NOTICE);
    return pages;
  }
  private page(s: Session) {
    const q = s.questions[s.index];
    const rows: Array<
      | ActionRowBuilder<ButtonBuilder>
      | ActionRowBuilder<StringSelectMenuBuilder>
    > = [];
    let content: string;
    if (q) {
      content = `${eventDisplay(s.event.title)}\nQuestion ${s.index + 1}/${s.questions.length} (${q.required ? "required" : "optional"})\n${eventDisplay(q.label)}\nCurrent answer: ${eventDisplay(String(s.answers[q.id] ?? "(blank)")).slice(0, 1000)}`;
      if (q.type.endsWith("CHOICE")) {
        const selected = s.answers[q.id];
        const values = Array.isArray(selected)
          ? selected
          : selected
            ? [selected]
            : [];
        rows.push(
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(`sign_choice:${s.id}:${s.index}`)
              .setPlaceholder("Choose an answer")
              .setMinValues(q.required ? 1 : 0)
              .setMaxValues(q.type === "SINGLE_CHOICE" ? 1 : q.options!.length)
              .addOptions(
                q.options!.map((label, n) => ({
                  label,
                  value: String(n),
                  default: values.includes(label),
                }))
              )
          )
        );
      }
      const buttons = [
        this.button(s, "back", "Back").setDisabled(s.index === 0),
      ];
      if (q.type.endsWith("TEXT"))
        buttons.push(this.button(s, "answer", "Answer", ButtonStyle.Primary));
      if (!q.required) buttons.push(this.button(s, "clear", "Clear"));
      buttons.push(
        this.button(s, "next", "Next", ButtonStyle.Primary),
        this.button(s, "cancel", "Cancel")
      );
      rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons));
    } else {
      const pages = this.review(s);
      s.reviewPage = Math.min(s.reviewPage, pages.length - 1);
      content = `${pages[s.reviewPage]}\n\nReview page ${s.reviewPage + 1}/${pages.length}`;
      rows.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          this.button(s, "back", "Edit answers").setDisabled(
            !s.questions.length
          ),
          this.button(s, "prevreview", "Previous").setDisabled(
            s.reviewPage === 0
          ),
          this.button(s, "nextreview", "Next").setDisabled(
            s.reviewPage === pages.length - 1
          ),
          this.button(
            s,
            "submit",
            "Agree & submit",
            ButtonStyle.Success
          ).setDisabled(s.reviewPage !== pages.length - 1),
          this.button(s, "cancel", "Cancel")
        )
      );
    }
    if (s.reserveApplication)
      content = `Regular sign-ups were closed or full when you started. This is a reserve application; final status is checked again on submission.\n\n${content}`;
    return { content, components: rows, allowedMentions: { parse: [] as [] } };
  }
  async handleButtonPress(i: ButtonInteraction): Promise<void> {
    let submissionClaimed = false;
    let submissionSaved = false;
    try {
      if (i.customId.startsWith(SIGN_NAMESPACE)) {
        await this.handleSignupControl(i);
        return;
      }
      if (i.customId.startsWith("sign_ign:")) {
        const { token } = this.usernamePrompt(i);
        await i.showModal(
          new ModalBuilder()
            .setCustomId(`sign_ign_submit:${token}`)
            .setTitle("Link your Minecraft account")
            .addComponents(
              new ActionRowBuilder<TextInputBuilder>().addComponents(
                new TextInputBuilder()
                  .setCustomId("ign")
                  .setLabel("Minecraft username")
                  .setStyle(TextInputStyle.Short)
                  .setMinLength(1)
                  .setMaxLength(16)
                  .setRequired(true)
              )
            )
        );
        return;
      }
      const s = await this.session(i);
      if (!s) return;
      const action = i.customId.split(":")[0].slice(5);
      const q = s.questions[s.index];
      if (action === "answer" && q) {
        const modal = new ModalBuilder()
          .setCustomId(`sign_text:${s.id}:${s.index}`)
          .setTitle("Event answer");
        const text = new TextInputBuilder()
          .setCustomId("answer")
          .setLabel(q.label.slice(0, 45))
          .setStyle(
            q.type === "LONG_TEXT"
              ? TextInputStyle.Paragraph
              : TextInputStyle.Short
          )
          .setMaxLength(1000)
          .setRequired(q.required);
        const saved = s.answers[q.id];
        if (typeof saved === "string" && saved) text.setValue(saved);
        modal.addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(text)
        );
        await i.showModal(modal);
        return;
      }
      if (action === "cancel") {
        this.sessions.delete(s.id);
        await i.update({
          content: "Application cancelled. Saved submissions were not changed.",
          components: [],
        });
        return;
      }
      if (action === "submit") {
        if (
          s.index < s.questions.length ||
          s.reviewPage !== this.review(s).length - 1
        )
          throw new EventRequestError("Review all pages before submitting.");
        // Consume before the first asynchronous acknowledgement. Throttling is
        // not an admission guard for slow or concurrent submissions.
        if (this.sessions.get(s.id) !== s)
          throw new EventRequestError(
            "This form was already submitted. Check /sign view."
          );
        this.sessions.delete(s.id);
        submissionClaimed = true;
        await i.deferUpdate();
        const result = await eventService.signup(
          s.guildId,
          s.event.id,
          s.userId,
          {
            answers: s.answers,
            formRevision: s.event.formRevision,
            editing: s.editing,
            expectedSignupUpdatedAt: s.expectedSignupUpdatedAt,
            acceptedTerms: true,
            draftDisclosureVersion: EVENT_DRAFT_DISCLOSURE_VERSION,
            minecraftUsername: s.identityWasLinked ? undefined : s.username,
            expectedMinecraftUUID: s.minecraftUUID,
          }
        );
        submissionSaved = true;
        await syncEventDiscord(i.client, s.guildId);
        await i.editReply({
          content: `Application saved. ${result.status === "RESERVE" ? "You are on the reserve list." : "Your registration is confirmed."} Use /sign view, /sign edit or /sign withdraw to manage it.`,
          components: [],
          allowedMentions: { parse: [] },
        });
        // Only announce committed applications, never the player's answers.
        try {
          await i.followUp({
            content: `<@${s.userId}> ${s.editing ? "updated their application" : "signed up"} for ${eventDisplay(s.event.title)} — ${eventStatusLabel(result.status)}.`,
            allowedMentions: { parse: [] },
          });
        } catch (error) {
          console.warn("[events] Public sign-up notification failed", error);
        }
        return;
      }
      if (action === "next") {
        const answer = q && s.answers[q.id];
        if (
          q?.required &&
          (!answer ||
            (Array.isArray(answer) ? answer.length === 0 : !answer.trim()))
        )
          throw new EventRequestError(
            "Answer this required question before continuing."
          );
        s.index = Math.min(s.index + 1, s.questions.length);
        s.reviewPage = 0;
      }
      if (action === "back") {
        s.index = Math.max(0, s.index - 1);
        s.reviewPage = 0;
      }
      if (action === "clear" && q && !q.required) delete s.answers[q.id];
      if (action === "prevreview") s.reviewPage = Math.max(0, s.reviewPage - 1);
      if (action === "nextreview")
        s.reviewPage = Math.min(this.review(s).length - 1, s.reviewPage + 1);
      await i.update(this.page(s));
    } catch (error) {
      if (submissionClaimed) {
        const message = eventRequestMessage(error);
        await this.error(
          i,
          new EventRequestError(
            submissionSaved
              ? "Your application was saved, but the response or role updates could not be completed. Use /sign view to check it."
              : `${message} Check /sign view before reopening /sign up or /sign edit.`
          )
        );
      } else await this.error(i, error);
    }
  }
  async handleSelectMenu(i: StringSelectMenuInteraction): Promise<void> {
    try {
      const s = await this.session(i);
      if (!s) return;
      if (Number(i.customId.split(":")[2]) !== s.index)
        throw new EventRequestError("This choice form is stale.");
      const q = s.questions[s.index];
      if (!q || !q.options)
        throw new EventRequestError("That question is no longer active.");
      const selected = i.values.map((value) => q.options![Number(value)]);
      if (selected.some((value) => value === undefined))
        throw new EventRequestError("Invalid choice.");
      s.answers[q.id] =
        q.type === "SINGLE_CHOICE" ? (selected[0] ?? "") : selected;
      await i.update(this.page(s));
    } catch (error) {
      await this.error(i, error);
    }
  }
  async handleModalSubmit(i: ModalSubmitInteraction): Promise<void> {
    try {
      if (i.customId.startsWith("sign_ign_submit:")) {
        const { token, prompt } = this.usernamePrompt(i);
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const event = await eventService.get(prompt.guildId);
        if (
          event.id !== prompt.eventId ||
          !["OPEN", "CLOSED"].includes(event.state)
        )
          throw new EventRequestError(
            "This event is no longer accepting applications. Use /sign up again."
          );
        const roster = await eventService.roster(prompt.guildId, event.id);
        const row = roster.find((r) => r.discordUserId === prompt.userId);
        if (row && row.status !== "WITHDRAWN")
          throw new EventRequestError(
            "You have already applied. Use /sign edit to correct your answers."
          );
        const identity = await eventService.identity(
          prompt.userId,
          i.fields.getTextInputValue("ign")
        );
        // Another modal may have completed while account verification was in flight.
        this.usernamePrompt(i);
        this.usernamePrompts.delete(token);
        const session = this.createSession(
          prompt.userId,
          prompt.guildId,
          prompt.channelId,
          event,
          roster,
          row,
          false,
          identity
        );
        await i.editReply(this.page(session));
        return;
      }
      const s = await this.session(i);
      if (!s) return;
      if (Number(i.customId.split(":")[2]) !== s.index)
        throw new EventRequestError("This answer form is stale.");
      const q = s.questions[s.index];
      if (!q || !q.type.endsWith("TEXT"))
        throw new EventRequestError("Invalid text question.");
      s.answers[q.id] = i.fields.getTextInputValue("answer").trim();
      if (i.isFromMessage()) await i.update(this.page(s));
      else await i.reply({ ...this.page(s), flags: MessageFlags.Ephemeral });
    } catch (error) {
      await this.error(i, error);
    }
  }
  private async error(i: Component, error: unknown) {
    const payload = {
      content: eventRequestMessage(error),
      allowedMentions: { parse: [] as [] },
    };
    if (i.customId.startsWith("sign_ign_submit:") && i.deferred && !i.replied)
      await i.editReply(payload);
    else if (i.deferred || i.replied)
      await i.followUp({ ...payload, flags: MessageFlags.Ephemeral });
    else await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
  }
}
