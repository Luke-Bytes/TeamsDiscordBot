// Discord's 8,000-character aggregate limit is per command, not per request.
// https://discord.com/developers/docs/interactions/application-commands
export const COMMAND_SIZE_LIMIT = 8000;
export const COMMAND_SIZE_WARNING = 7000;

type CommandSizeNode = {
  name?: string;
  description?: string;
  name_localizations?: Record<string, string | null> | null;
  description_localizations?: Record<string, string | null> | null;
  value?: string | number;
  options?: readonly CommandSizeNode[];
  choices?: readonly CommandSizeNode[];
};

function longest(
  defaultValue?: string,
  localizations?: Record<string, string | null> | null
): number {
  return Math.max(
    defaultValue?.length ?? 0,
    ...Object.values(localizations ?? {}).map((value) => value?.length ?? 0)
  );
}

export function commandSize(node: CommandSizeNode): number {
  return (
    longest(node.name, node.name_localizations) +
    longest(node.description, node.description_localizations) +
    // Count numeric choice values conservatively as their string representation.
    (node.value === undefined ? 0 : String(node.value).length) +
    (node.options ?? []).reduce((sum, option) => sum + commandSize(option), 0) +
    (node.choices ?? []).reduce((sum, choice) => sum + commandSize(choice), 0)
  );
}

export function validateCommandSizes(
  commands: readonly CommandSizeNode[],
  warn: (message: string) => void = console.warn
): void {
  const oversized: string[] = [];
  for (const command of commands) {
    const size = commandSize(command);
    const detail = `/${command.name} size=${size}/${COMMAND_SIZE_LIMIT}`;
    if (size > COMMAND_SIZE_LIMIT) oversized.push(detail);
    else if (size >= COMMAND_SIZE_WARNING)
      warn(`Application command nearing size limit: ${detail}`);
  }
  if (oversized.length) {
    throw new Error(
      `Application command registration blocked (size limit exceeded): ${oversized.join(", ")}. Split the oversized commands before registering.`
    );
  }
}
