import { randomUUID } from "crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  MessageFlags,
} from "discord.js";
import type { StandaloneEvent } from "@prisma/client";
import {
  eventTeamBulkService,
  BulkTeamInput,
  BulkTeamPlan,
} from "../logic/EventTeamBulkService";
import { syncEventTeams } from "../logic/EventTeamDiscordSync";
import {
  EventRequestError,
  eventRequestMessage,
} from "../logic/EventRequestError";
import { fetchGuildMember } from "../util/DiscordFailures";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { eventDisplay, eventPages } from "./EventPresentation";
import { teamSyncText } from "./EventTeamCommands";

export const EVENT_BULK_CONTROL = "event_bulk:";
const TTL = 5 * 60_000;
interface Pending {
  userId: string;
  channelId: string;
  expectedRevision: number;
  input: BulkTeamInput;
  plan: BulkTeamPlan;
  expiresAt: number;
}
const pending = new Map<string, Pending>();

export function bulkPreviewText(plan: BulkTeamPlan): string {
  const lines = [
    `Bulk assignment — ${eventDisplay(plan.eventTitle)} / ${eventDisplay(plan.team.name)}`,
    `Playing members: ${plan.playingBefore} → ${plan.playingAfter} (capacity: ${plan.team.playingCapacity ?? "unlimited"}${plan.confirmed ? "; advisory after confirmation" : ""})`,
    ...plan.entries.map(
      (e) =>
        `${eventDisplay(e.name)} — ${e.action === "skip" ? "already in team (unchanged)" : e.action === "transfer" ? "transfer from " + eventDisplay(e.previousTeam!) : "assign"}`
    ),
    ...plan.errors.map((error) => "ERROR: " + eventDisplay(error)),
    plan.errors.length
      ? "No changes made. Correct every error and run the command again."
      : plan.entries.every((e) => e.action === "skip")
        ? "All listed players already belong to this team. No changes needed."
        : "No changes made yet. Confirm this exact batch within 5 minutes.",
  ];
  return lines.join("\n");
}

export async function showEventBulkPreview(
  i: ChatInputCommandInteraction,
  event: StandaloneEvent
) {
  const input: BulkTeamInput = {
    guildId: i.guildId!,
    eventId: event.id,
    teamId: i.options.getString("team", true),
    players: i.options.getString("players", true),
    transfer: i.options.getBoolean("transfer") ?? false,
  };
  const plan = await eventTeamBulkService.preview(input);
  const pages = eventPages(bulkPreviewText(plan));
  for (const [token, request] of pending)
    if (
      request.expiresAt <= Date.now() ||
      (request.userId === i.user.id && request.input.guildId === input.guildId)
    )
      pending.delete(token);
  const valid =
    !plan.errors.length && plan.entries.some((e) => e.action !== "skip");
  const token = randomUUID();
  const components = valid
    ? [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`${EVENT_BULK_CONTROL}confirm:${token}`)
            .setLabel("Confirm bulk assignment")
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`${EVENT_BULK_CONTROL}cancel:${token}`)
            .setLabel("Cancel")
            .setStyle(ButtonStyle.Secondary)
        ),
      ]
    : [];
  if (valid)
    pending.set(token, {
      userId: i.user.id,
      channelId: i.channelId,
      expectedRevision: event.revision,
      input,
      plan,
      expiresAt: Date.now() + TTL,
    });
  try {
    await i.editReply({
      content: pages[0],
      allowedMentions: { parse: [] },
      components: pages.length === 1 ? components : [],
    });
    for (let n = 1; n < pages.length; n++)
      await i.followUp({
        content: pages[n],
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
        components: n === pages.length - 1 ? components : [],
      });
  } catch (error) {
    pending.delete(token);
    throw error;
  }
}

export async function handleEventBulkButton(i: ButtonInteraction) {
  const match = /^event_bulk:(confirm|cancel):([a-f0-9-]{36})$/.exec(
    i.customId
  );
  const request = match && pending.get(match[2]);
  if (
    !request ||
    request.expiresAt <= Date.now() ||
    request.input.guildId !== i.guildId ||
    request.channelId !== i.channelId ||
    request.userId !== i.user.id
  ) {
    await i.reply({
      content:
        "This bulk assignment preview has expired or belongs to another organiser.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  pending.delete(match![2]);
  if (match![1] === "cancel") {
    await i.update({
      content: "Bulk assignment cancelled. No changes made.",
      components: [],
    });
    return;
  }
  await i.deferUpdate();
  let result: Awaited<ReturnType<typeof eventTeamBulkService.confirm>>;
  try {
    const member = i.guild && (await fetchGuildMember(i.guild, i.user.id));
    if (!member || !PermissionsUtil.hasRole(member, "organiserRole"))
      throw new EventRequestError(
        "You no longer have permission to manage event teams."
      );
    result = await eventTeamBulkService.confirm(
      request.input,
      request.plan,
      request.expectedRevision
    );
  } catch (error) {
    await i.editReply({
      content: `${eventRequestMessage(error)} Check the team list before retrying.`,
      components: [],
      allowedMentions: { parse: [] },
    });
    return;
  }
  let sync: string;
  try {
    sync = teamSyncText(
      await syncEventTeams(
        i.client,
        request.input.guildId,
        request.input.eventId
      )
    );
  } catch {
    sync = "Discord reconciliation pending; use /event team sync.";
  }
  const pages = eventPages(
    `Bulk assignment saved. Assigned: ${result.assigned}; transferred: ${result.transferred}; already in team: ${result.skipped}.\n${sync}`
  );
  try {
    await i.editReply({
      content: pages[0],
      components: [],
      allowedMentions: { parse: [] },
    });
    for (const content of pages.slice(1))
      await i.followUp({
        content,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
  } catch {
    await i.followUp({
      content:
        "Bulk assignment saved, but the result could not be displayed. Use /event manage or /event team list to inspect the saved assignments before retrying.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }
}
