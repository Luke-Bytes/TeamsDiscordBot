import type { Message } from "discord.js";
import { Channels } from "../Channels";
import { eventDraftService, EventDraftView } from "./EventDraftService";

/** All event draft presentations in shared Discord history must carry this marker. */
export const EVENT_DRAFT_MESSAGE_MARKER = "EVENT_DRAFT:v1";

export function isEventDraftMessage(message: {
  content?: string;
  embeds?: readonly { footer?: { text?: string } | null }[];
}): boolean {
  return (
    !!message.content?.includes(EVENT_DRAFT_MESSAGE_MARKER) ||
    !!message.embeds?.some((embed) =>
      embed.footer?.text?.includes(EVENT_DRAFT_MESSAGE_MARKER)
    )
  );
}

export type EventPickingMessageAdapter = (
  message: Message<boolean>,
  draft: EventDraftView
) => Promise<void>;

let adapter: EventPickingMessageAdapter | undefined;
// A routing hint only, never evidence that the channel is free or owned.
// Preserve the original channel across a configuration change and restart.
const knownChannels = new Map<string, string>();

export function rememberEventPickingChannel(
  guildId: string,
  view: EventDraftView | null
): void {
  if (view?.draft.pickingChannelId)
    knownChannels.set(guildId, view.draft.pickingChannelId);
  else knownChannels.delete(guildId);
}

export function isEventPickingChannelCandidate(
  message: Message<boolean>
): boolean {
  return (
    !!message.guild &&
    !!message.channelId &&
    (message.channelId === Channels.teamPicking?.id ||
      message.channelId === knownChannels.get(message.guild.id))
  );
}

/** Register the Package 5 adapter. It runs under the normal roster queue;
 * it may call event transactions but must not re-enter the roster queue. */
export function setEventPickingMessageAdapter(
  handler?: EventPickingMessageAdapter
): void {
  adapter = handler;
}

export async function getEventPickingOwnership(guildId: string) {
  const view = await eventDraftService.getActiveDraftByGuild(guildId);
  rememberEventPickingChannel(guildId, view);
  return view;
}

/** Fail closed on an unavailable or inconsistent durable claim. */
export async function normalPickingBlockReason(
  guildId?: string
): Promise<string | null> {
  const ownerGuildId =
    Channels.teamPicking?.guild?.id ?? Channels.gameFeed?.guild?.id ?? guildId;
  if (!ownerGuildId)
    return "Cannot verify shared picking channel ownership. Retry when the channel is available.";
  try {
    const owner = await getEventPickingOwnership(ownerGuildId);
    return owner
      ? "An event draft owns the team-picking channel. Finish or cancel the event draft before starting Friendly War team picking."
      : null;
  } catch {
    return "Cannot verify event draft ownership. Retry when the database is available.";
  }
}

/** Call only under the normal roster queue, including the actual deletion. */
export async function normalPickingCleanupChannels(
  guildId: string,
  channelIds: string[],
  pickingChannelId: string
): Promise<string[]> {
  const known = knownChannels.get(guildId);
  if (
    !channelIds.includes(pickingChannelId) &&
    (!known || !channelIds.includes(known))
  )
    return channelIds;
  try {
    const owner = await getEventPickingOwnership(guildId);
    return owner
      ? channelIds.filter(
          (id) => id !== pickingChannelId && id !== owner.draft.pickingChannelId
        )
      : channelIds;
  } catch {
    // Keep cleaning unrelated resources when ownership cannot be verified.
    return channelIds.filter((id) => id !== pickingChannelId && id !== known);
  }
}

/** Return true when the shared message must not reach ordinary game handlers.
 * A failed ownership lookup is intentionally consumed, not routed to a normal draft. */
export async function routeEventPickingMessage(
  message: Message<boolean>,
  dispatch = true
): Promise<boolean> {
  if (!message.guild || !isEventPickingChannelCandidate(message)) return false;
  if (message.author.bot) return true;
  let owner: EventDraftView | null;
  try {
    owner = await getEventPickingOwnership(message.guild.id);
  } catch {
    return true;
  }
  if (!owner) return false;
  if (dispatch && owner.draft.pickingChannelId === message.channelId)
    await adapter?.(message, owner);
  return true;
}
