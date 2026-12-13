import {
  ApplicationCommandType,
  ChannelType,
  ContextMenuCommandBuilder,
  InteractionContextType,
} from "discord.js";
import type { ChatInputCommandInteraction } from "discord.js";
import type { Command } from "./CommandInterface";

// Default to server and direct bot DMs. Explicit exceptions retain guild
// membership, channel, role, or live-game boundaries; they are not permission grants.
const GUILD_ONLY_COMMANDS = new Set([
  // Organiser and developer operations.
  "announce",
  "captain",
  "cleanup",
  "debug-scenario",
  "event",
  "event-game",
  "fix-game",
  "massregister",
  "modcheck",
  "performance",
  "player",
  "punish",
  "recover-game",
  "restart",
  "role",
  "scripts",
  "season-recap",
  "test",
  "tierlist",
  "title",
  "username",
  "verify",
  "winner",
  // Live game, event, channel, and role interactions.
  "captainnominate",
  "class",
  "forfeit",
  "game",
  "missing",
  "mvp",
  "need",
  "nickname",
  "plan",
  "register",
  "registered",
  "sign",
  "spectate",
  "team",
  "teamless",
  "unregister",
  "vc",
  // Community-sensitive account associations and disciplinary records.
  "igns",
  "punished",
]);

export function isGuildOnlyCommand(name: string): boolean {
  return GUILD_ONLY_COMMANDS.has(name);
}

export function commandType(command: Command): ApplicationCommandType {
  return command.data instanceof ContextMenuCommandBuilder
    ? command.data.type
    : ApplicationCommandType.ChatInput;
}

export function requiresGuild(command: Command): boolean {
  return (
    command.guildOnly === true ||
    commandType(command) !== ApplicationCommandType.ChatInput ||
    isGuildOnlyCommand(command.name)
  );
}

export function isBotDirectMessage(
  interaction: Pick<ChatInputCommandInteraction, "context" | "channel">
): boolean {
  return (
    interaction.context === InteractionContextType.BotDM ||
    interaction.channel?.type === ChannelType.DM
  );
}

export function serializeCommand(command: Command, guildScoped: boolean) {
  const data = command.data.toJSON();
  // Discord only accepts contexts on global commands. Dev remains guild scoped.
  if (guildScoped) {
    if ("contexts" in data) delete data.contexts;
    return data;
  }
  return {
    ...data,
    contexts: requiresGuild(command)
      ? [InteractionContextType.Guild]
      : [InteractionContextType.Guild, InteractionContextType.BotDM],
  };
}
