import { EventRequestError } from "../logic/EventRequestError";
import {
  ButtonInteraction,
  ChannelType,
  ChatInputCommandInteraction,
  Message,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from "discord.js";
import type { StandaloneEvent } from "@prisma/client";
import { Channels } from "../Channels";
import {
  eventDraftService,
  EventDraftView,
  StartEventDraft,
} from "../logic/EventDraftService";
import {
  ensureDraftRoles,
  syncEventTeams,
} from "../logic/EventTeamDiscordSync";
import { eventQuestions } from "../logic/EventService";
import { eventStatusLabel } from "../util/DiscordPresentation";
import { eventTeamService } from "../logic/EventTeamService";
import { PermissionsUtil } from "../util/PermissionsUtil";
import {
  draftText,
  EVENT_DRAFT_CONTROL,
  refreshEventDraft,
} from "./EventDraftPresentation";
import {
  EVENT_DRAFT_MESSAGE_MARKER,
  setEventPickingMessageAdapter,
} from "../logic/EventPickingOwnership";
import { eventPages } from "./EventPresentation";
import {
  confirmEventTeams,
  requireTeamPreflight,
  teamSyncText,
} from "./EventTeamCommands";

export type StartDraft = (input: StartEventDraft) => Promise<EventDraftView>;

export function registerEventDraftCommands(data: SlashCommandBuilder) {
  data.addSubcommandGroup((group) => {
    group
      .setName("draft")
      .setDescription("Run standalone event captain drafting");
    group.addSubcommand((sub) =>
      sub
        .setName("start")
        .setDescription("Start a draft with explicit captain order")
        .addStringOption((o) =>
          o
            .setName("format")
            .setDescription("Draft format")
            .setRequired(true)
            .addChoices(
              { name: "Standard", value: "STANDARD" },
              { name: "Snake", value: "SNAKE" }
            )
        )
        .addStringOption((o) =>
          o
            .setName("order")
            .setDescription(
              "Team names or IDs, separated by |, in picking order"
            )
            .setRequired(true)
        )
        .addStringOption((o) =>
          o
            .setName("questions")
            .setDescription(
              "Optional question IDs or numbers separated by |; none by default"
            )
        )
        .addBooleanOption((o) =>
          o
            .setName("publish")
            .setDescription(
              "Selected answers will be visible to everyone with picking channel access"
            )
        )
        .addStringOption((o) =>
          o
            .setName("event")
            .setDescription("Event (defaults to current)")
            .setAutocomplete(true)
        )
    );
    for (const action of ["status", "cancel"])
      group.addSubcommand((sub) =>
        sub
          .setName(action)
          .setDescription(`${action} the event draft`)
          .addStringOption((o) =>
            o
              .setName("event")
              .setDescription("Event (defaults to current)")
              .setAutocomplete(true)
          )
      );
    return group;
  });
}

export function resolveOrder(
  teams: { id: string; name: string }[],
  order: string
): string[] {
  const ids = order.split("|").map((part) => {
    const input = part.trim().toLowerCase();
    const matches = teams.filter(
      (t) => t.id.toLowerCase() === input || t.name.toLowerCase() === input
    );
    if (matches.length !== 1)
      throw new EventRequestError(
        "Every order entry must match one event team. Use team IDs for ambiguous names."
      );
    return matches[0].id;
  });
  if (ids.length !== teams.length || new Set(ids).size !== ids.length)
    throw new EventRequestError("Specify every team exactly once.");
  return ids;
}

export function resolvePublicQuestions(
  event: StandaloneEvent,
  input: string | null,
  publish: boolean | null
): string[] {
  if (!input?.trim()) return [];
  if (!publish)
    throw new EventRequestError(
      "Set publish:true to acknowledge that selected answers are visible to everyone with access to the picking channel."
    );
  const questions = eventQuestions(event);
  const ids = input.split("|").map((part) => {
    const value = part.trim();
    const question =
      questions.find((q) => q.id === value) ??
      (/^[1-9]\d*$/.test(value) ? questions[Number(value) - 1] : undefined);
    if (!question)
      throw new EventRequestError(
        "Unknown question. Use /event view to inspect question numbers."
      );
    return question.id;
  });
  if (new Set(ids).size !== ids.length)
    throw new EventRequestError("Do not select a question more than once.");
  return ids;
}

export async function executeEventDraft(
  i: ChatInputCommandInteraction,
  event: StandaloneEvent,
  start?: StartDraft
): Promise<string> {
  const guildId = i.guildId!,
    eventId = event.id,
    action = i.options.getSubcommand();
  if (action === "start") {
    if (!start)
      throw new EventRequestError("Draft acquisition is unavailable.");
    const channel = Channels.teamPicking;
    if (
      !channel ||
      channel.type !== ChannelType.GuildText ||
      channel.guild.id !== guildId
    )
      throw new EventRequestError(
        "Configure a shared team-picking text channel in this server."
      );
    const bot = channel.guild.members.me;
    if (
      !bot ||
      !channel
        .permissionsFor(bot)
        ?.has([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
        ])
    )
      throw new EventRequestError(
        "The bot needs View Channel, Send Messages and Read Message History in the picking channel."
      );
    const teams = await eventTeamService.list(guildId, eventId);
    const orderedTeamIds = resolveOrder(
      teams,
      i.options.getString("order", true)
    );
    const selectedQuestionIds = resolvePublicQuestions(
      event,
      i.options.getString("questions"),
      i.options.getBoolean("publish")
    );
    const format = i.options.getString("format", true);
    if (format !== "STANDARD" && format !== "SNAKE")
      throw new EventRequestError("Invalid format.");
    await requireTeamPreflight(i, eventId);
    const organiser = await i.guild?.members
      .fetch({ user: i.user.id, force: true })
      .catch(() => undefined);
    if (!PermissionsUtil.hasRole(organiser, "organiserRole"))
      throw new EventRequestError(
        "Organiser permission could not be verified."
      );
    await start({
      guildId,
      eventId,
      channelId: channel.id,
      format,
      orderedTeamIds,
      selectedQuestionIds,
      expectedFormRevision: event.formRevision,
      expectedEventRevision: event.revision,
    });
    const sync = await ensureDraftRoles(i.client, guildId, eventId);
    let display = "Draft display published.";
    try {
      await refreshEventDraft(i.client, guildId, eventId);
    } catch {
      display = "Draft display pending. Use /event draft status to recover.";
    }
    return `Draft saved. ${display}\n${teamSyncText(sync)}`;
  }
  const view = await eventDraftService.getDraft(guildId, eventId);
  if (!view) return "No draft has been started.";
  if (action === "cancel") {
    await eventDraftService.cancel({
      guildId,
      eventId,
      runId: view.draft.runId,
      expectedRevision: view.draft.revision,
    });
    let display = "";
    try {
      await refreshEventDraft(i.client, guildId, eventId);
    } catch {
      display = "\nDisplay update pending.";
    }
    return `Draft cancelled; draft-created picks removed.${display}\n${teamSyncText(await syncEventTeams(i.client, guildId, eventId))}`;
  }
  if (action !== "status")
    throw new EventRequestError("Unknown draft operation.");
  let display = "";
  try {
    await refreshEventDraft(i.client, guildId, eventId);
  } catch {
    display = " Display update pending; check the picking channel and retry.";
  }
  const invalid =
    view.draft.status === "INVALIDATED" ||
    (["ACTIVE", "AWAITING_CONFIRMATION"].includes(view.draft.status) &&
      !!(view.configurationIssue || view.draft.invalidationReason));
  return `Draft: ${eventStatusLabel(view.draft.status)}; ${view.draft.pickCount} picks, ${view.eligiblePlayers.length} available.${invalid ? " Cancel and restart to resolve invalid configuration." : ""}${display}`;
}

export function registerEventDraftMessageAdapter() {
  setEventPickingMessageAdapter(handleEventDraftMessage);
}

export async function handleEventDraftMessage(
  message: Message<boolean>,
  view: EventDraftView
) {
  const { draft, nextTurn } = view;
  if (
    !message.guild ||
    message.author.bot ||
    message.system ||
    message.channelId !== draft.pickingChannelId ||
    draft.status !== "ACTIVE" ||
    nextTurn?.captainDiscordId !== message.author.id ||
    !message.content.trim()
  )
    return;
  let picked: Awaited<ReturnType<typeof eventDraftService.pick>>;
  try {
    picked = await eventDraftService.pick({
      guildId: message.guild.id,
      eventId: draft.eventId,
      runId: draft.runId,
      expectedRevision: draft.revision,
      channelId: message.channelId,
      captainDiscordId: message.author.id,
      identifier: message.content,
    });
  } catch {
    await message.reply({
      content:
        "Pick rejected. Use an eligible Minecraft IGN or Discord mention on your turn. Check /event draft status if needed.",
      allowedMentions: { parse: [], repliedUser: false },
    });
    return;
  }
  let displayPending = false;
  try {
    await refreshEventDraft(message.client, message.guild.id, draft.eventId);
  } catch {
    displayPending = true;
  }
  const current =
    picked.nextTurn &&
    picked.roster.find((r) => r.id === picked.nextTurn?.captainSignupId);
  const selected =
    picked.picked &&
    picked.roster.find((r) => r.id === picked.picked?.signupId);
  const outcome =
    picked.draft.status === "INVALIDATED"
      ? "Draft invalidated. An organiser must cancel and restart."
      : selected
        ? `Picked ${draftText(selected.minecraftUsername)}.${current ? ` Next captain: ${draftText(current.minecraftUsername)}.` : " Picking complete; organiser confirmation required."}`
        : "Draft state updated.";
  await message.reply({
    content: `${EVENT_DRAFT_MESSAGE_MARKER}\n${outcome}${displayPending ? " Display update pending; use /event draft status." : ""}`,
    allowedMentions: { parse: [], repliedUser: false },
  });
}

export async function handleEventDraftButton(i: ButtonInteraction) {
  const [prefix, runId, rev, action, page] = i.customId.split(":");
  const revision = Number(rev);
  if (
    prefix + ":" !== EVENT_DRAFT_CONTROL ||
    !i.guildId ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !["confirm", "teams", "pool"].includes(action)
  ) {
    await i.reply({
      content: "Invalid draft control.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (action === "confirm") {
    const member = await i.guild?.members
      .fetch({ user: i.user.id, force: true })
      .catch(() => undefined);
    if (!PermissionsUtil.hasRole(member, "organiserRole")) {
      await i.reply({
        content: "Only organisers can confirm teams.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
  }
  await i.deferReply(
    action === "confirm" ? {} : { flags: MessageFlags.Ephemeral }
  );
  try {
    const owner = await eventDraftService.getActiveDraftByGuild(i.guildId);
    if (
      !owner ||
      owner.draft.runId !== runId ||
      owner.draft.revision !== revision ||
      owner.draft.pickingChannelId !== i.channelId
    )
      throw new EventRequestError(
        "Stale draft control. Use /event draft status."
      );
    const eventId = owner.draft.eventId;
    if (action === "confirm") {
      if (i.message.id !== owner.draft.displayMessageIds[0])
        throw new EventRequestError("Stale draft control.");
      const pages = eventPages(
        await confirmEventTeams(i, eventId, {
          runId,
          expectedRevision: revision,
        })
      );
      await i.editReply({ content: pages[0], allowedMentions: { parse: [] } });
      for (const content of pages.slice(1))
        await i.followUp({ content, allowedMentions: { parse: [] } });
    } else {
      const n = Number(page);
      if (!Number.isSafeInteger(n) || n < 0)
        throw new EventRequestError("Invalid page.");
      await refreshEventDraft(i.client, i.guildId, eventId, {
        runId,
        revision,
        kind: action as "teams" | "pool",
        page: n,
        messageId: i.message.id,
      });
      await i.editReply("Page updated.");
    }
  } catch {
    await i.editReply(
      "Draft control failed or is stale. Use /event draft status or /event team sync."
    );
  }
}
