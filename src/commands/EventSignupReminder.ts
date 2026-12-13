import { EventRequestError } from "../logic/EventRequestError";
import {
  ChatInputCommandInteraction,
  InteractionType,
  Message,
  PermissionFlagsBits,
} from "discord.js";
import { ConfigManager } from "../ConfigManager";
import { eventService } from "../logic/EventService";
import { eventDisplay } from "./EventPresentation";
import { eventSignupControls } from "./EventSignupControls";

const signupPrompt = "Complete your private form to sign up.";

// Read the original slash-command acknowledgement, not its reply chain:
// successful submissions are authoritative in the database even if their
// public confirmations were deleted.
export function signupAttemptUser(
  message: Message,
  botId: string,
  openedAt: Date
): string | undefined {
  if (
    message.author.id !== botId ||
    message.createdTimestamp < openedAt.getTime() ||
    message.content !== signupPrompt
  )
    return undefined;
  const legacy = message.interaction;
  if (
    legacy &&
    (legacy.type !== InteractionType.ApplicationCommand ||
      !/^sign(?: up)?$/i.test(legacy.commandName))
  )
    return undefined;
  const metadata = message.interactionMetadata;
  if (metadata && metadata.type !== InteractionType.ApplicationCommand)
    return undefined;
  return metadata?.user.id ?? legacy?.user.id;
}

export async function remindIncompleteEventSignups(
  i: ChatInputCommandInteraction
): Promise<string> {
  if (!i.guild || !i.guildId)
    throw new EventRequestError("Use this in the event server.");
  const guildId = i.guildId;
  const event = await eventService.get(guildId);
  if (!event.openedAt || !["OPEN", "CLOSED"].includes(event.state))
    throw new EventRequestError(
      "The current event is not accepting applications."
    );

  const channelId = ConfigManager.getConfig().channels.eventSignUps;
  const channel = channelId ? await i.guild.channels.fetch(channelId) : null;
  if (!channel?.isTextBased() || !channel.isSendable())
    throw new EventRequestError(
      "The configured event sign-up channel is unavailable."
    );
  if (
    !channel
      .permissionsFor(i.client.user)
      ?.has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.ReadMessageHistory,
      ])
  )
    throw new EventRequestError(
      "The bot needs View Channel and Read Message History in the sign-up channel."
    );

  const attempts = new Set<string>();
  let before: string | undefined;
  for (;;) {
    const messages = await channel.messages.fetch({
      limit: 100,
      before,
      cache: false,
    });
    if (!messages.size) break;
    let oldest: Message | undefined;
    for (const message of messages.values()) {
      const userId = signupAttemptUser(
        message,
        i.client.user.id,
        event.openedAt
      );
      if (userId) attempts.add(userId);
      if (!oldest || BigInt(message.id) < BigInt(oldest.id)) oldest = message;
    }
    if (
      !oldest ||
      oldest.createdTimestamp < event.openedAt.getTime() ||
      messages.size < 100
    )
      break;
    before = oldest.id;
  }

  // Check saved applications after scanning, including withdrawals. Never
  // encourage someone who explicitly withdrew to reapply.
  const current = await eventService.get(guildId);
  if (current.id !== event.id || !["OPEN", "CLOSED"].includes(current.state))
    throw new EventRequestError(
      "The current event changed during the scan. No reminders were sent."
    );
  const submitted = new Set(
    (await eventService.roster(guildId, event.id)).map(
      (row) => row.discordUserId
    )
  );
  const pending = [...attempts].filter((id) => !submitted.has(id));
  if (!pending.length) return "No unfinished sign-ups found for this event.";

  // Keep both the content length and explicit allowed user mentions within
  // Discord's limits, even for events with many applicants.
  let sent = 0;
  for (let offset = 0; offset < pending.length; offset += 50) {
    const users = pending.slice(offset, offset + 50);
    await channel.send({
      content: `**Reminder — ${eventDisplay(current.title)}**\n${users.map((id) => `<@${id}>`).join(" ")}\nHey! Looks like you started signing up but didn't quite finish your form. If you're still up for playing, just run \`/sign up\` again (or finish your form if it's still open) and make sure you accept the terms at the end! If sign-ups are closed, you can still join the reserve list.`,
      components: [eventSignupControls(event.id)],
      allowedMentions: { parse: [], users },
    });
    sent += users.length;
  }
  return `Sent a sign-up reminder to ${sent} player${sent === 1 ? "" : "s"} in <#${channel.id}>.`;
}
