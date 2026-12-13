import { randomBytes } from "node:crypto";

export type InteractionOwner = {
  userId: string;
  guildId: string;
  channelId: string;
};

type Entry<T> = {
  owner: InteractionOwner;
  value: T;
  expiresAt: number;
  lastNavigation: number;
};

export class OwnedInteractionSessions<T> {
  private readonly sessions = new Map<string, Entry<T>>();

  constructor(
    private readonly ttlMs = 15 * 60_000,
    private readonly capacity = 512
  ) {}

  public create(owner: InteractionOwner, value: T): string {
    const now = Date.now();
    for (const [key, entry] of this.sessions)
      if (entry.expiresAt <= now) this.sessions.delete(key);
    while (this.sessions.size >= this.capacity) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    const token = randomBytes(12).toString("hex");
    this.sessions.set(token, {
      owner,
      value,
      expiresAt: now + this.ttlMs,
      lastNavigation: -Infinity,
    });
    return token;
  }

  private entry(token: string, owner: InteractionOwner): Entry<T> | undefined {
    const entry = this.sessions.get(token);
    if (!entry) return;
    if (entry.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      return;
    }
    if (
      entry.owner.userId === owner.userId &&
      entry.owner.guildId === owner.guildId &&
      entry.owner.channelId === owner.channelId
    )
      return entry;
  }

  public get(token: string, owner: InteractionOwner): T | undefined {
    return this.entry(token, owner)?.value;
  }

  public consume(token: string, owner: InteractionOwner): T | undefined {
    const entry = this.entry(token, owner);
    if (!entry) return;
    this.sessions.delete(token);
    return entry.value;
  }

  public allowNavigation(
    token: string,
    owner: InteractionOwner,
    intervalMs = 500
  ): boolean {
    const entry = this.entry(token, owner);
    const now = Date.now();
    if (!entry || now - entry.lastNavigation < intervalMs) return false;
    entry.lastNavigation = now;
    return true;
  }
}
