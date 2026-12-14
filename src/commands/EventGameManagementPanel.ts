import {
  ActionRowBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type ButtonBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildMember,
  type InteractionEditReplyOptions,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import { eventService } from "../logic/EventService";
import {
  eventGameService,
  assertGameRevision,
} from "../logic/EventGameService";
import {
  EventRequestError,
  eventRequestMessage,
} from "../logic/EventRequestError";
import { fetchGuildMember } from "../util/DiscordFailures";
import { PermissionsUtil } from "../util/PermissionsUtil";
import {
  OwnedInteractionSessions,
  type InteractionOwner,
} from "../util/OwnedInteractionSessions";
import { parseInteractionId } from "../util/InteractionRoutes";
import {
  eventStatusLabel,
  presentationText,
  summaryEmbeds,
} from "../util/DiscordPresentation";
import { rosterLocked } from "../logic/EventGameRosterState";
import {
  GAME_NAMESPACE,
  choiceView,
  gameActions,
  gameDashboard,
  gamePanelButton,
  noMentions,
  pageChoices,
  gameReportEmbeds,
} from "./EventGameManagementViews";
import type { GamePanelState, GameTarget } from "./EventGamePanelState";
import {
  beginGameSelection,
  chooseGameSelection,
  saveGameSelection,
  selectionPrompt,
} from "./EventGamePanelSelections";
import {
  announcementForm,
  gameMutationForm,
  readAnnouncement,
  readGameMutation,
} from "./EventGamePanelForms";
import { applyGameMutation, gamePanelReport } from "./EventGamePanelOperations";
import { scheduleAndPublishGame } from "./EventGameOperations";

type Control =
  | ButtonInteraction
  | StringSelectMenuInteraction
  | ModalSubmitInteraction;
type Entry = ChatInputCommandInteraction | Control;
const safe = { allowedMentions: noMentions };
function ownerOf(i: Entry): InteractionOwner | undefined {
  if (!i.guild || !i.guildId || i.guild.id !== i.guildId || !i.channelId)
    return;
  return { guildId: i.guildId, channelId: i.channelId, userId: i.user.id };
}
function activeEvent(state: string) {
  return state === "OPEN" || state === "CLOSED";
}
const status = {
  SCHEDULED: "Scheduled",
  IN_PROGRESS: "In progress",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
  ABANDONED: "Abandoned",
} as const;
const reopen =
  "Reopen /event-game manage to inspect the current match before retrying.";

export class EventGameManagementPanel {
  private readonly sessions = new OwnedInteractionSessions<GamePanelState>();

  isOwnedNavigation(i: ButtonInteraction) {
    const owner = ownerOf(i),
      route = parseInteractionId(i.customId, GAME_NAMESPACE);
    return !!(
      owner &&
      route &&
      ["prev", "next", "back", "refresh"].includes(route.action) &&
      this.sessions.get(route.token, owner)
    );
  }

  private async authorise(guild: Guild, userId: string) {
    const member = await fetchGuildMember(guild, userId);
    if (!member || !PermissionsUtil.hasRole(member, "organiserRole"))
      throw new EventRequestError(
        "You no longer have permission to manage event matches."
      );
  }

  private async events(owner: InteractionOwner, page = 0) {
    const choices = (await eventService.list(owner.guildId)).map((e) => ({
      label: e.title,
      value: e.id,
      description: eventStatusLabel(e.state),
    }));
    const target: GamePanelState = {
      kind: "events",
      page: pageChoices(choices, page).page,
      choices,
    };
    return this.render(owner, target);
  }

  private async games(owner: InteractionOwner, eventId: string, page = 0) {
    const event = await eventService.get(owner.guildId, eventId);
    const games = await eventGameService.list(owner.guildId, event.id);
    const choices = games.map((g) => ({
      label: `#${g.number} — ${g.title || g.map}`,
      value: String(g.number),
      description: `${g.type === "OFFICIAL" ? "Official" : "Practice"} · ${status[g.status]}${rosterLocked(g) ? " · Locked" : ""}`,
    }));
    const target: GamePanelState = {
      kind: "games",
      eventId,
      page: pageChoices(choices, page).page,
      choices,
    };
    const token = this.sessions.create(owner, target);
    const extra =
      activeEvent(event.state) && event.teamsConfirmedAt
        ? [
            gamePanelButton(
              "announce",
              token,
              "New announcement",
              ButtonStyle.Primary
            ),
          ]
        : [];
    return choiceView(
      token,
      presentationText(event.title) + " — Matches",
      games.length
        ? "Choose a scheduled, active or historical match."
        : "No matches yet. Create an announcement when event teams are confirmed.",
      choices,
      target.page,
      extra
    );
  }

  private async dashboard(
    owner: InteractionOwner,
    eventId: string,
    number: number,
    exactId?: string
  ) {
    const [event, game] = await Promise.all([
      eventService.get(owner.guildId, eventId),
      eventGameService.get(owner.guildId, eventId, number),
    ]);
    if (exactId !== undefined && game.id !== exactId)
      throw new EventRequestError("This match no longer exists.");
    const active = activeEvent(event.state);
    const token = this.sessions.create(owner, {
      kind: "game",
      eventId,
      game,
      choices: gameActions(game, active),
      active,
    });
    return gameDashboard(token, game, event.title, active);
  }

  private render(
    owner: InteractionOwner,
    target: GamePanelState
  ): InteractionEditReplyOptions {
    const token = this.sessions.create(owner, target);
    if (target.kind === "events")
      return choiceView(
        token,
        "Event matches",
        "Select an event, including a finished event to browse its history.",
        target.choices,
        target.page
      );
    if (target.kind === "select") {
      const prompt = selectionPrompt(target.selection);
      return choiceView(
        token,
        `Game #${target.game.number} — ${prompt.title}`,
        prompt.description,
        target.choices,
        target.page,
        prompt.save
          ? [
              gamePanelButton(
                "save",
                token,
                "Review & save",
                ButtonStyle.Primary
              ),
            ]
          : []
      );
    }
    if (target.kind === "report") {
      return {
        ...safe,
        content: null,
        attachments: [],
        embeds: [target.pages[target.page]],
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            gamePanelButton("back", token, "Match management"),
            gamePanelButton("prev", token, "Previous").setDisabled(
              target.page === 0
            ),
            gamePanelButton("next", token, "Next").setDisabled(
              target.page + 1 >= target.pages.length
            )
          ),
        ],
      };
    }
    if (target.kind === "announce") {
      return {
        ...safe,
        content: null,
        attachments: [],
        embeds: [
          new EmbedBuilder()
            .setTitle("New match announcement")
            .setColor(0x5865f2)
            .setDescription(
              `Create a ${target.type.toLowerCase()} match. All active teams will be invited; select playing sides later after reviewing registration.`
            ),
        ],
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            gamePanelButton(
              "form",
              token,
              "Enter match details",
              ButtonStyle.Primary
            ),
            gamePanelButton("back", token, "Cancel")
          ),
        ],
      };
    }
    if (target.kind === "confirm" || target.kind === "form") {
      const description =
        target.kind === "confirm"
          ? target.description
          : target.data.form === "result"
            ? `Record ${target.data.outcome.toLowerCase()}${target.data.winner ? " for Side " + target.data.winner : ""}${target.data.forfeits ? " (forfeits: " + target.data.forfeits + ")" : ""}? Confirm known times and optional result notes in the form. Actual participation is recorded separately.`
            : target.data.form === "participant-correction"
              ? `Replace the recorded team list with ${target.data.players.length} explicitly selected actual participants? A correction reason is required.`
              : "Enter the remaining details to save this change.";
      const pages = summaryEmbeds(
        `Game #${target.game.number} — Review change`,
        description
      );
      const page = target.kind === "confirm" ? (target.page ?? 0) : 0;
      return {
        ...safe,
        content: null,
        attachments: [],
        embeds: [pages[page]],
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            gamePanelButton(
              target.kind === "confirm" ? "confirm" : "form",
              token,
              target.kind === "confirm" ? "Confirm" : "Enter details",
              ButtonStyle.Primary
            ),
            gamePanelButton("back", token, "Cancel"),
            ...(pages.length > 1
              ? [
                  gamePanelButton("prev", token, "Previous").setDisabled(
                    page === 0
                  ),
                  gamePanelButton("next", token, "Next").setDisabled(
                    page + 1 >= pages.length
                  ),
                ]
              : [])
          ),
        ],
      };
    }
    throw new EventRequestError("This panel is no longer available.");
  }

  async open(i: ChatInputCommandInteraction) {
    const owner = ownerOf(i);
    if (!owner)
      throw new EventRequestError("Use event matches in the event server.");
    await this.authorise(i.guild!, owner.userId);
    const requested = i.options.getString("event"),
      number = i.options.getInteger("game");
    if (!requested && number == null)
      return i.editReply(await this.events(owner));
    const event = await eventService.get(owner.guildId, requested ?? undefined);
    return i.editReply(
      number == null
        ? await this.games(owner, event.id)
        : await this.dashboard(owner, event.id, number)
    );
  }

  private async publicOpen(i: ButtonInteraction, owner: InteractionOwner) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await this.authorise(i.guild!, owner.userId);
    const match = /^ux:eg:open:([a-f0-9]{24}):([1-9]\d*):([a-f0-9]{24})$/i.exec(
      i.customId
    );
    if (!match || !Number.isSafeInteger(Number(match[2])))
      throw new EventRequestError(
        "This announcement control is no longer valid."
      );
    const game = await eventGameService.get(
      owner.guildId,
      match[1],
      Number(match[2])
    );
    if (
      game.id !== match[3] ||
      i.message.author.id !== i.client.user?.id ||
      !game.deliveries.some(
        (d) =>
          d.channelId === i.channelId &&
          d.messageId === i.message.id &&
          ["SENT", "READY"].includes(d.status)
      )
    )
      throw new EventRequestError(
        "This message is not a verified announcement for this match."
      );
    await i.editReply(
      await this.dashboard(owner, game.eventId, game.number, game.id)
    );
  }

  private async fresh(owner: InteractionOwner, target: GameTarget) {
    const current = await eventGameService.get(
      owner.guildId,
      target.eventId,
      target.game.number
    );
    if (current.id !== target.game.id)
      throw new EventRequestError("This match no longer exists.");
    assertGameRevision(current, target.game.revision);
    return current;
  }

  private async report(
    owner: InteractionOwner,
    target: GameTarget,
    title: string,
    text: string
  ) {
    const game = await eventGameService.get(
      owner.guildId,
      target.eventId,
      target.game.number
    );
    if (game.id !== target.game.id)
      throw new EventRequestError("This match no longer exists.");
    return this.render(owner, {
      kind: "report",
      eventId: target.eventId,
      game,
      pages: gameReportEmbeds(title, text),
      page: 0,
    });
  }

  private async navigate(
    i: ButtonInteraction | StringSelectMenuInteraction,
    owner: InteractionOwner,
    target: GamePanelState,
    action: string,
    value?: string
  ): Promise<InteractionEditReplyOptions> {
    const delta = action === "prev" ? -1 : 1;
    if (action === "back") {
      if (target.kind === "events" || target.kind === "games")
        return this.events(owner);
      if (target.kind === "game" || target.kind === "announce")
        return this.games(owner, target.eventId);
      if ("game" in target)
        return this.dashboard(
          owner,
          target.eventId,
          target.game.number,
          target.game.id
        );
    }
    if (target.kind === "events") {
      if (action === "select" && value) return this.games(owner, value);
      if (action === "prev" || action === "next")
        return this.events(owner, target.page + delta);
    }
    if (target.kind === "games") {
      if (action === "select" && value)
        return this.dashboard(owner, target.eventId, Number(value));
      if (action === "prev" || action === "next")
        return this.games(owner, target.eventId, target.page + delta);
      if (action === "announce") {
        const event = await eventService.get(owner.guildId, target.eventId);
        if (!activeEvent(event.state) || !event.teamsConfirmedAt)
          throw new EventRequestError(
            "Confirm active event teams before announcing."
          );
        const token = this.sessions.create(owner, target);
        return {
          ...safe,
          content: null,
          attachments: [],
          embeds: [
            new EmbedBuilder()
              .setColor(0x5865f2)
              .setTitle("New match")
              .setDescription("Choose practice or official classification."),
          ],
          components: [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              gamePanelButton("practice", token, "Practice"),
              gamePanelButton("official", token, "Official"),
              gamePanelButton("back", token, "Cancel")
            ),
          ],
        };
      }
      if (action === "practice" || action === "official")
        return this.render(owner, {
          kind: "announce",
          eventId: target.eventId,
          type: action === "practice" ? "PRACTICE" : "OFFICIAL",
        });
    }
    if (target.kind === "game") {
      if (action === "refresh")
        return this.dashboard(
          owner,
          target.eventId,
          target.game.number,
          target.game.id
        );
      if (action === "select" && value) {
        const game = await this.fresh(owner, target);
        if (["roster", "details", "attendance"].includes(value))
          return this.report(
            owner,
            target,
            `Game #${game.number} — ${value === "roster" ? "Registration & roster" : value === "attendance" ? "Voice attendance" : "Match details"}`,
            await gamePanelReport(i.guild!, game, value)
          );
        const event = await eventService.get(owner.guildId, target.eventId);
        if (
          !activeEvent(event.state) ||
          !gameActions(game, true).some((c) => c.value === value)
        )
          throw new EventRequestError("This action is no longer available.");
        return this.render(
          owner,
          await beginGameSelection(i.guild!, { ...target, game }, value)
        );
      }
    }
    if (target.kind === "report" && (action === "prev" || action === "next"))
      return this.render(owner, {
        ...target,
        page: Math.max(
          0,
          Math.min(target.page + delta, target.pages.length - 1)
        ),
      });
    if (target.kind === "select") {
      await this.fresh(owner, target);
      if (action === "prev" || action === "next")
        return this.render(owner, {
          ...target,
          page: pageChoices(target.choices, target.page + delta).page,
        });
      if (action === "select" && value)
        return this.render(
          owner,
          await chooseGameSelection(i.guild!, target, value)
        );
      if (action === "save")
        return this.render(owner, saveGameSelection(target));
    }
    if (target.kind === "confirm") {
      if (action === "prev" || action === "next") {
        const max = summaryEmbeds("Review", target.description).length - 1;
        return this.render(owner, {
          ...target,
          page: Math.max(0, Math.min((target.page ?? 0) + delta, max)),
        });
      }
      if (action === "confirm") {
        const game = await this.fresh(owner, target);
        const notice = await applyGameMutation(
          i.guild!,
          game,
          owner.userId,
          target.mutation
        );
        return this.report(
          owner,
          target,
          `Game #${game.number} — Action outcome`,
          notice
        );
      }
    }
    throw new EventRequestError("This action is no longer available.");
  }

  private async submit(
    i: ModalSubmitInteraction,
    owner: InteractionOwner,
    target: GamePanelState
  ) {
    if (target.kind === "announce-modal") {
      const result = await scheduleAndPublishGame(
        i.guild!,
        target.eventId,
        owner.userId,
        readAnnouncement(i, target.type)
      );
      return this.report(
        owner,
        { eventId: target.eventId, game: result.game },
        `Game #${result.game.number} — Announcement`,
        [
          "Match saved.",
          `${result.game.deliveries.filter((d) => d.status === "READY").length} of ${result.game.deliveries.length} announcements ready.`,
          result.warning,
        ]
          .filter(Boolean)
          .join("\n")
      );
    }
    if (target.kind === "modal") {
      const game = await this.fresh(owner, target);
      const mutation = readGameMutation(i, target.data);
      const notice = await applyGameMutation(
        i.guild!,
        game,
        owner.userId,
        mutation
      );
      return this.report(
        owner,
        target,
        `Game #${game.number} — Action outcome`,
        notice
      );
    }
    throw new EventRequestError("This form is no longer available.");
  }

  async handle(i: Control) {
    const owner = ownerOf(i);
    let outcomeReady = false;
    try {
      if (
        !owner ||
        !PermissionsUtil.hasRole(i.member as GuildMember, "organiserRole")
      )
        throw new EventRequestError(
          "Only organisers can manage event matches."
        );
      if (i.isButton() && i.customId.startsWith(GAME_NAMESPACE + "open:"))
        return await this.publicOpen(i, owner);
      const route = parseInteractionId(i.customId, GAME_NAMESPACE);
      const target = route && this.sessions.get(route.token, owner);
      if (!route || !target)
        throw new EventRequestError(
          "This control has expired or belongs to another organiser."
        );
      if (
        i.isButton() &&
        route.action === "form" &&
        (target.kind === "form" || target.kind === "announce")
      ) {
        const modalState: GamePanelState =
          target.kind === "form"
            ? { ...target, kind: "modal", parent: route.token }
            : { ...target, kind: "announce-modal", parent: route.token };
        const token = this.sessions.create(owner, modalState);
        const customId = GAME_NAMESPACE + "submit:" + token;
        return await i.showModal(
          target.kind === "form"
            ? gameMutationForm(customId, target.data)
            : announcementForm(customId, target.type)
        );
      }
      const value = i.isStringSelectMenu() ? i.values[0] : undefined;
      if (
        i.isStringSelectMenu() &&
        (route.action !== "select" ||
          !value ||
          !("choices" in target) ||
          !pageChoices(
            target.choices,
            "page" in target ? target.page : 0
          ).items.some((c) => c.value === value))
      )
        throw new EventRequestError(
          "This selection does not belong to the current view."
        );
      if (
        i.isModalSubmit() &&
        (!i.isFromMessage() ||
          route.action !== "submit" ||
          (target.kind !== "modal" && target.kind !== "announce-modal") ||
          !this.sessions.consume(target.parent, owner))
      )
        throw new EventRequestError(
          "The original panel changed. Reopen the editor."
        );
      if (
        i.isButton() &&
        this.isOwnedNavigation(i) &&
        !this.sessions.allowNavigation(route.token, owner)
      )
        throw new EventRequestError("Wait a moment before continuing.");
      if (!this.sessions.consume(route.token, owner))
        throw new EventRequestError("This control has already been used.");
      await i.deferUpdate();
      await this.authorise(i.guild!, owner.userId);
      const payload = i.isModalSubmit()
        ? await this.submit(i, owner, target)
        : await this.navigate(i, owner, target, route.action, value);
      outcomeReady =
        i.isModalSubmit() ||
        (target.kind === "confirm" && route.action === "confirm");
      await i.editReply(payload);
    } catch (error) {
      const content = outcomeReady
        ? "The action finished, but its response could not be delivered. Changes may already be saved. " +
          reopen
        : eventRequestMessage(error) + " " + reopen;
      if (i.deferred || i.replied)
        await i.followUp({ content, flags: MessageFlags.Ephemeral, ...safe });
      else await i.reply({ content, flags: MessageFlags.Ephemeral, ...safe });
    }
  }
}
