import { Interaction, MessageFlags, RepliableInteraction } from "discord.js";
import type { Command } from "../commands/CommandInterface";

export function matchesInteractionRoute(id: string, route: string): boolean {
  return id === route || (route.endsWith(":") && id.startsWith(route));
}

function componentKind(interaction: Interaction) {
  return interaction.isButton?.()
    ? "buttonIds"
    : interaction.isStringSelectMenu?.()
      ? "selectMenuIds"
      : interaction.isUserSelectMenu?.()
        ? "userSelectMenuIds"
        : interaction.isModalSubmit?.()
          ? "modalIds"
          : null;
}

function registeredUxRoute(
  command: Command,
  interaction: Interaction
): string | undefined {
  const kind = componentKind(interaction);
  if (
    !kind ||
    !("customId" in interaction) ||
    !command.interactionNamespace ||
    !interaction.customId.startsWith(command.interactionNamespace)
  )
    return;
  const matches = command[kind]?.filter(
    (route) =>
      route.startsWith(command.interactionNamespace!) &&
      route !== command.interactionNamespace &&
      matchesInteractionRoute(interaction.customId, route)
  );
  return matches?.length === 1 ? matches[0] : undefined;
}

export function isRecoveryIndependentRoute(
  command: Command | undefined,
  interaction: Interaction
): boolean {
  if (
    !command ||
    !("customId" in interaction) ||
    !interaction.customId.startsWith("ux:")
  )
    return false;
  const route = registeredUxRoute(command, interaction);
  return (
    route !== undefined &&
    command.recoveryIndependentIds?.includes(route) === true
  );
}

export function resolveComponentRoute(
  commands: readonly Command[],
  interaction: Interaction
): Command | undefined {
  const kind = componentKind(interaction);
  if (!kind || !("customId" in interaction)) return;
  const id = interaction.customId;
  if (id.startsWith("ux:")) {
    const owners = commands.filter(
      (command) =>
        command.interactionNamespace &&
        /^ux:[a-z]+:$/.test(command.interactionNamespace) &&
        id.startsWith(command.interactionNamespace)
    );
    if (owners.length !== 1) return;
    const command = owners[0];
    return registeredUxRoute(command, interaction) ? command : undefined;
  }
  return commands.find((command) =>
    command[kind]?.some((route) => id === route || id.startsWith(route))
  );
}

/** IDs are opaque, bounded and delimited; callers validate action and target. */
export function parseInteractionId(
  id: string,
  namespace: `ux:${string}:`
): { action: string; token: string } | undefined {
  if (id.length > 100 || !id.startsWith(namespace)) return;
  const parts = id.slice(namespace.length).split(":");
  if (
    parts.length !== 2 ||
    !/^[a-z-]+$/.test(parts[0]) ||
    !/^[a-f0-9]{24}$/.test(parts[1])
  )
    return;
  return { action: parts[0], token: parts[1] };
}

export async function replyStaleControl(
  interaction: RepliableInteraction
): Promise<void> {
  if (!interaction.replied && !interaction.deferred) {
    await interaction.reply({
      content:
        "This control is no longer available. Reopen it using the command.",
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }
}
