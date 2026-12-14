import { Message, MessageType, TextChannel } from "discord.js";
import { isEventDraftMessage } from "../EventPickingOwnership";
import { isEventGameMessage } from "../EventGameMessageIdentity";
import { gameFeed } from "./GameFeed";
import { CurrentGameManager } from "../CurrentGameManager";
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
  const game = CurrentGameManager.getCurrentGame();
  const token = game.getLifecycleToken();
  gameFeed.stopFeed(channel);
  // Register both builders in the same synchronous turn. Neither must adopt
  // a replacement match while the other remains bound to the recovered one.
  await Promise.all([
    addRegisteredPlayersFeed(channel, ids.registration),
    addTeamsGameFeed(channel, ids.teams),
  ]);
  if (game.getLifecycleToken() !== token)
    throw new Error("Recovered game changed before feed startup.");
  await gameFeed.startFeed(channel);
  if (game.getLifecycleToken() !== token)
    throw new Error("Recovered game changed during feed startup.");
}
