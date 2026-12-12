import { Guild, GuildMember } from "discord.js";

export function discordErrorCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = (error as { code?: unknown }).code;
  return typeof value === "number" ? value : undefined;
}

export function isUnknownMessage(error: unknown): boolean {
  return discordErrorCode(error) === 10008;
}

export function isUnknownInteraction(error: unknown): boolean {
  return discordErrorCode(error) === 10062;
}

/** Only an explicit Discord 10007 proves that a member has left. */
export async function fetchGuildMember(
  guild: Guild,
  userId: string
): Promise<GuildMember | null> {
  try {
    const member = await guild.members.fetch({ user: userId, force: true });
    // A mock returning undefined is not evidence of a departure.
    if (!member)
      throw new Error(`Guild member lookup returned no result: ${userId}`);
    return member;
  } catch (error) {
    if (discordErrorCode(error) === 10007) return null;
    throw error;
  }
}

/**
 * Targeted Gateway fetch avoids consuming the member GET bucket. Missing
 * results (including timeouts) are not proof of departure: verify via REST.
 * Return per-member outcomes so callers can preserve their failure policies.
 */
export async function fetchGuildMembers(
  guild: Guild,
  userIds: string[]
): Promise<Map<string, PromiseSettledResult<GuildMember | null>>> {
  const started = Date.now();
  const ids = [...new Set(userIds)];
  const results = new Map<string, PromiseSettledResult<GuildMember | null>>();
  if (ids.length === 0) return results;
  let gateway = 0;
  let fallback = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    if (chunk.length > 1) {
      try {
        const members = await guild.members.fetch({ user: chunk, time: 3000 });
        for (const id of chunk) {
          const member = members.get(id);
          if (member?.id === id && !member.partial) {
            results.set(id, { status: "fulfilled", value: member });
            gateway++;
          }
        }
      } catch (error) {
        console.warn(
          `event=discord.members.gateway outcome=fallback error_type=${error instanceof Error ? error.name : "unknown"}`
        );
      }
    }
    const missing = chunk.filter((id) => !results.has(id));
    fallback += missing.length;
    for (let j = 0; j < missing.length; j += 5) {
      const batch = missing.slice(j, j + 5);
      const settled = await Promise.allSettled(
        batch.map((id) => fetchGuildMember(guild, id))
      );
      batch.forEach((id, index) => results.set(id, settled[index]));
    }
  }
  console.info(
    `event=discord.members.fetch requested=${ids.length} gateway=${gateway} rest=${fallback} duration_ms=${Date.now() - started}`
  );
  return results;
}

/** Only for optional presentation after (or independent of) a domain mutation.
 * Never use for acknowledgement, permissions, role/voice cleanup or persistence. */
export async function bestEffortPresentation(
  context: string,
  action: () => Promise<unknown>
): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.warn(
      `event=discord.presentation outcome=failed operation=${context} code=${discordErrorCode(error) ?? "other"}`
    );
  }
}

export async function withObsoleteMessageGuard(
  operation: "edit" | "delete",
  message: { id?: string; channelId?: string },
  action: () => Promise<unknown>
): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (isUnknownMessage(error)) {
      console.warn(
        `Obsolete Discord message missing operation=${operation} channel=${message.channelId ?? "unknown"} message=${message.id ?? "unknown"} code=10008`
      );
      return;
    }
    throw error;
  }
}
