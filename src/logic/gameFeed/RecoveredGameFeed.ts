import { Message, MessageType, TextChannel } from "discord.js";
import { isEventDraftMessage } from "../EventPickingOwnership";
import { isEventGameMessage } from "../EventGameMessageIdentity";
import { gameFeed } from "./GameFeed";
import { addRegisteredPlayersFeed } from "./RegisteredGameFeed";
import { addTeamsGameFeed } from "./TeamsGameFeed";

export type RecoveredFeedIds = { registration?: string; teams?: string };

export const RECOVERED_FEED_PAUSED = "Game-feed updates were not resumed";

/** Only normal channel publications, never command replies or draft evidence. */
export function findRecoveredFeedMessages(
  messages: Message<true>[],
  channelId: string,
  botId: string | undefined
): { registration?: Message<true>; teams?: Message<true> } {
  const candidates = messages
    .filter(
      (message) =>
        message.channelId === channelId &&
        message.author.id === botId &&
        message.type === MessageType.Default &&
        !message.interactionMetadata &&
        !message.interaction &&
        !message.webhookId &&
        !message.content &&
        message.embeds.length === 1 &&
        !isEventDraftMessage(message) &&
        !isEventGameMessage(message)
    )
    .sort((a, b) => b.createdTimestamp - a.createdTimestamp);
  return {
    registration: candidates.find((message) =>
      /^Registered Players \(\d+\)$/.test(message.embeds[0].title ?? "")
    ),
    teams: candidates.find(
      (message) => message.embeds[0].title === "Current Teams"
    ),
  };
}

/** Called only after confirmed installation, never during evidence collection. */
export async function resumeRecoveredGameFeed(
  channel: TextChannel,
  ids: RecoveredFeedIds
): Promise<void> {
  gameFeed.stopFeed(channel);
  await addRegisteredPlayersFeed(channel, ids.registration);
  await addTeamsGameFeed(channel, ids.teams);
  await gameFeed.startFeed(channel);
}
