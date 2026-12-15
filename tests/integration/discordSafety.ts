import { randomUUID } from "node:crypto";
import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const snowflake = (value: unknown): value is string =>
  typeof value === "string" && /^\d{17,20}$/.test(value);

/** Fixed, credential-free diagnostic for a refused Discord target. */
export class DiscordTargetError extends Error {}

export function assertDiscordTarget(
  dev: { enabled: boolean; guildId: string },
  appId: string | undefined,
  bot: { id: string; bot?: boolean },
  applicationId: string,
  guild: { id: string; features: readonly string[] },
  anchors: { configured: readonly string[]; fetched: readonly string[] }[]
) {
  if (dev.enabled !== true || !snowflake(dev.guildId))
    throw new DiscordTargetError("Development guild is not explicitly enabled");
  if (
    !snowflake(appId) ||
    bot.bot !== true ||
    bot.id !== appId ||
    applicationId !== appId
  )
    throw new DiscordTargetError(
      "Bot/application identity does not match APP_ID"
    );
  if (guild.id !== dev.guildId || guild.features.includes("DISCOVERABLE"))
    throw new DiscordTargetError(
      "Guild is not the configured private development target"
    );
  if (
    anchors.length !== 2 ||
    anchors.some(
      ({ configured, fetched }) =>
        !configured.length ||
        configured.some((id) => !snowflake(id) || !fetched.includes(id))
    )
  )
    throw new DiscordTargetError(
      "Configured channel or role anchors do not match the guild"
    );
}

export type ResourceKind = "category" | "text" | "voice" | "role";
export type OwnedResource = {
  id: string;
  kind: ResourceKind;
  parentId?: string;
};
export class DiscordRunLedger {
  readonly run = "teams-discord-" + randomUUID();
  private readonly owned = new Map<string, OwnedResource>();
  readonly uncertain = new Set<string>();
  record(resource: OwnedResource) {
    if (
      !snowflake(resource.id) ||
      this.owned.has(resource.id) ||
      this.owned.size >= 16
    )
      throw new Error("Invalid or excessive resource ownership");
    if (resource.kind === "text" || resource.kind === "voice") {
      if (
        !resource.parentId ||
        this.owned.get(resource.parentId)?.kind !== "category"
      )
        throw new Error("Channel is not inside the tracked test category");
    }
    this.owned.set(resource.id, resource);
  }
  require(id: string) {
    const resource = this.owned.get(id);
    if (!resource) throw new Error("Refusing to mutate an untracked resource");
    return resource;
  }
  entries() {
    return [...this.owned.values()];
  }
  async cleanup(
    remove: (resource: OwnedResource) => Promise<void>,
    absent: (resource: OwnedResource) => Promise<boolean>
  ) {
    const failures: string[] = [...this.uncertain];
    const order = { text: 0, voice: 0, role: 1, category: 2 };
    const resources = this.entries().sort(
      (a, b) => order[a.kind] - order[b.kind]
    );
    for (const resource of resources) {
      try {
        if (!(await absent(resource))) await remove(this.require(resource.id));
      } catch {
        // Verify separately even if the deletion acknowledgement was lost.
      }
      try {
        if (!(await absent(resource))) failures.push(resource.id);
      } catch {
        failures.push(resource.id);
      }
    }
    return failures;
  }
}

export async function withDiscordCleanup<T>(
  work: () => Promise<T>,
  cleanup: () => Promise<string[]>
): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await work() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  const failures = await cleanup();
  if (failures.length) throw new Error("Discord cleanup unverified");
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/** Exclusive on this host; a stale lock deliberately requires investigation. */
export function acquireDiscordLock(
  guildId: string,
  botId: string,
  run: string
) {
  if (!snowflake(guildId) || !snowflake(botId))
    throw new Error("Invalid lock target");
  const path = join(tmpdir(), `teams-discord-${guildId}-${botId}.lock`);
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, run + "\n");
  } finally {
    closeSync(fd);
  }
  return () => unlinkSync(path);
}
