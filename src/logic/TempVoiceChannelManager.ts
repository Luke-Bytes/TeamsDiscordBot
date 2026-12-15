import {
  ChannelType,
  Client,
  Guild,
  PermissionFlagsBits,
  OverwriteType,
  VoiceChannel,
} from "discord.js";
import { prismaClient } from "../database/prismaClient";
import { ConfigManager } from "../ConfigManager";
import { discordErrorCode } from "../util/DiscordFailures";

export type TemporaryVoiceChannelRecord = {
  id?: string;
  guildId: string;
  channelId: string;
  ownerId: string;
  categoryId: string;
  name: string;
  createdAt: Date;
  expiresAt: Date;
  autoLockAt?: Date | null;
  locked: boolean;
  invitedUserIds: string[];
};

type TemporaryVoiceChannelDelegate = {
  findFirst(args: unknown): Promise<TemporaryVoiceChannelRecord | null>;
  findUnique?(args: unknown): Promise<TemporaryVoiceChannelRecord | null>;
  findMany(args?: unknown): Promise<TemporaryVoiceChannelRecord[]>;
  create(args: unknown): Promise<TemporaryVoiceChannelRecord>;
  update(args: unknown): Promise<TemporaryVoiceChannelRecord>;
  delete(args: unknown): Promise<TemporaryVoiceChannelRecord>;
};

export type CreateTempVoiceOptions = {
  guild: Guild;
  ownerId: string;
  name: string;
  userLimit?: number | null;
  private?: boolean;
  autoLockMinutes?: number | null;
  now?: Date;
};

export type CreateTempVoiceResult =
  | { ok: true; record: TemporaryVoiceChannelRecord; channel: VoiceChannel }
  | { ok: false; reason: "exists"; record: TemporaryVoiceChannelRecord }
  | { ok: false; reason: "missing_category" | "creation_unverified" };

const EXPIRY_MS = 12 * 60 * 60 * 1000;

export class TempVoiceChannelManager {
  public static readonly expiryMs = EXPIRY_MS;

  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly autoLockTimers = new Map<string, NodeJS.Timeout>();
  private readonly scheduledExpiryDelays = new Map<string, number>();
  private readonly mutationTails = new Map<string, Promise<void>>();
  private readonly uncertainCreations = new Map<string, string>();

  private async serialize<T>(
    guildId: string,
    ownerId: string,
    operation: () => Promise<T>
  ): Promise<T> {
    const key = `${guildId}:${ownerId}`;
    const previous = this.mutationTails.get(key) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined
    );
    this.mutationTails.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.mutationTails.get(key) === tail) this.mutationTails.delete(key);
    }
  }

  public async create(
    options: CreateTempVoiceOptions
  ): Promise<CreateTempVoiceResult> {
    return this.serialize(options.guild.id, options.ownerId, () =>
      this.createUnlocked(options)
    );
  }

  private async createUnlocked(
    options: CreateTempVoiceOptions
  ): Promise<CreateTempVoiceResult> {
    const categoryId =
      ConfigManager.getConfig().channels.temporaryVoiceCategory;
    if (!categoryId) return { ok: false, reason: "missing_category" };

    const ownerKey = `${options.guild.id}:${options.ownerId}`;
    const existing = await this.findByOwner(options.guild.id, options.ownerId);
    const uncertainChannelId = this.uncertainCreations.get(ownerKey);
    if (existing) {
      if (uncertainChannelId === existing.channelId) {
        this.uncertainCreations.delete(ownerKey);
        this.schedule(existing, options.guild);
      }
      return { ok: false, reason: "exists", record: existing };
    }
    if (uncertainChannelId) {
      try {
        if (await this.fetchVoiceChannel(options.guild, uncertainChannelId))
          return { ok: false, reason: "creation_unverified" };
      } catch {
        return { ok: false, reason: "creation_unverified" };
      }
      this.uncertainCreations.delete(ownerKey);
    }

    const now = options.now ?? new Date();
    const expiresAt = new Date(now.getTime() + EXPIRY_MS);
    const autoLockAt = options.autoLockMinutes
      ? new Date(now.getTime() + options.autoLockMinutes * 60_000)
      : null;
    const permissionOverwrites = options.private
      ? [
          {
            id: this.everyoneRoleId(options.guild),
            deny: [PermissionFlagsBits.Connect],
          },
          {
            id: options.ownerId,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.Connect,
            ],
          },
        ]
      : [];

    const channel = (await options.guild.channels.create({
      name: options.name,
      type: ChannelType.GuildVoice,
      parent: categoryId,
      userLimit: options.userLimit ?? undefined,
      permissionOverwrites,
    })) as VoiceChannel;

    let record: TemporaryVoiceChannelRecord;
    try {
      record = await this.delegate().create({
        data: {
          guildId: options.guild.id,
          channelId: channel.id,
          ownerId: options.ownerId,
          categoryId,
          name: options.name,
          createdAt: now,
          expiresAt,
          autoLockAt,
          locked: Boolean(options.private),
          invitedUserIds: [],
        },
      });
    } catch (error) {
      // A failed acknowledgement cannot prove the DB record wasn't created.
      // Preserve the Discord channel and identify the orphan for operator review.
      this.uncertainCreations.set(ownerKey, channel.id);
      console.error(
        `[temp-voice] record creation uncertain guild=${options.guild.id} channel=${channel.id} code=${discordErrorCode(error) ?? "other"}; inspect before manual cleanup`
      );
      return { ok: false, reason: "creation_unverified" };
    }

    this.schedule(record, options.guild);
    return { ok: true, record, channel };
  }

  public async recoverActiveChannels(client: Client): Promise<void> {
    const records = await this.delegate().findMany();
    const now = Date.now();
    for (const record of records) {
      const guild = await this.fetchGuild(client, record.guildId);
      if (!guild) {
        console.error(
          `[temp-voice] cannot verify guild=${record.guildId} channel=${record.channelId}; retaining DB record`
        );
        continue;
      }

      await this.serialize(guild.id, record.ownerId, async () => {
        const latest = await this.findExact(guild.id, record.channelId);
        if (!latest || latest.ownerId !== record.ownerId) return;
        try {
          const channel = await this.getVoiceChannel(guild, latest);
          if (!channel || latest.expiresAt.getTime() <= now) {
            await this.deleteRecordUnlocked(latest, guild);
            return;
          }
          this.schedule(latest, guild);
        } catch (error) {
          console.error(
            `[temp-voice] recovery verification failed guild=${guild.id} channel=${latest.channelId} code=${discordErrorCode(error) ?? "other"}; retaining record`
          );
          // Retry verification at expiry; do not delete an unverified resource.
          this.scheduleExpiry(
            latest,
            guild,
            Math.max(60_000, latest.expiresAt.getTime() - Date.now())
          );
        }
      });
    }
  }

  public async deleteForOwner(
    guild: Guild,
    ownerId: string
  ): Promise<TemporaryVoiceChannelRecord | null> {
    const record = await this.findByOwner(guild.id, ownerId);
    if (!record) return null;
    return this.deleteExact(record, guild);
  }

  public async findByOwner(
    guildId: string,
    ownerId: string
  ): Promise<TemporaryVoiceChannelRecord | null> {
    return this.delegate().findFirst({ where: { guildId, ownerId } });
  }

  public async findExact(
    guildId: string,
    channelId: string
  ): Promise<TemporaryVoiceChannelRecord | null> {
    return this.delegate().findFirst({ where: { guildId, channelId } });
  }

  private async mutate<T>(
    record: TemporaryVoiceChannelRecord,
    guild: Guild,
    operation: (latest: TemporaryVoiceChannelRecord) => Promise<T>
  ): Promise<T> {
    if (record.guildId !== guild.id)
      throw new Error("Temporary voice guild mismatch");
    return this.serialize(guild.id, record.ownerId, async () => {
      const latest = await this.findExact(guild.id, record.channelId);
      if (
        !latest ||
        latest.ownerId !== record.ownerId ||
        latest.expiresAt.getTime() <= Date.now()
      )
        throw new Error("Temporary voice channel is no longer active");
      return operation(latest);
    });
  }

  public async deleteExact(
    record: TemporaryVoiceChannelRecord,
    guild: Guild
  ): Promise<TemporaryVoiceChannelRecord | null> {
    if (record.guildId !== guild.id) return null;
    return this.serialize(guild.id, record.ownerId, async () => {
      const latest = await this.findExact(guild.id, record.channelId);
      if (!latest || latest.ownerId !== record.ownerId) return null;
      await this.deleteRecordUnlocked(latest, guild);
      return latest;
    });
  }

  public async lock(record: TemporaryVoiceChannelRecord, guild: Guild) {
    return this.mutate(record, guild, (latest) =>
      this.setLocked(latest, guild, true)
    );
  }

  public async unlock(record: TemporaryVoiceChannelRecord, guild: Guild) {
    return this.mutate(record, guild, (latest) =>
      this.setLocked(latest, guild, false)
    );
  }

  private async setLocked(
    record: TemporaryVoiceChannelRecord,
    guild: Guild,
    locked: boolean
  ) {
    const channel = await this.requireVoiceChannel(guild, record);
    if (locked)
      await channel.permissionOverwrites.edit(
        record.ownerId,
        { ViewChannel: true, Connect: true },
        { type: OverwriteType.Member }
      );
    await channel.permissionOverwrites.edit(
      this.everyoneRoleId(guild),
      { Connect: locked ? false : null },
      { type: OverwriteType.Role }
    );
    return this.delegate().update({
      where: { channelId: record.channelId },
      data: { locked },
    });
  }

  public async addUsers(
    record: TemporaryVoiceChannelRecord,
    guild: Guild,
    userIds: string[]
  ) {
    return this.mutate(record, guild, async (latest) => {
      const channel = await this.requireVoiceChannel(guild, latest);
      const added: string[] = [];
      const failed: string[] = [];
      for (const userId of new Set(userIds)) {
        if (userId === latest.ownerId || userId === guild.id) {
          failed.push(userId);
          continue;
        }
        try {
          const member = await guild.members.fetch({
            user: userId,
            force: true,
          });
          if (member.user.bot) {
            failed.push(userId);
            continue;
          }
          await channel.permissionOverwrites.edit(
            userId,
            { ViewChannel: true, Connect: true },
            { type: OverwriteType.Member }
          );
          added.push(userId);
        } catch {
          failed.push(userId);
        }
      }
      const updated = await this.delegate().update({
        where: { channelId: latest.channelId },
        data: {
          invitedUserIds: Array.from(
            new Set([...latest.invitedUserIds, ...added])
          ),
        },
      });
      return { record: updated, added, failed };
    });
  }

  public async removeUsers(
    record: TemporaryVoiceChannelRecord,
    guild: Guild,
    userIds: string[]
  ) {
    return this.mutate(record, guild, async (latest) => {
      const channel = await this.requireVoiceChannel(guild, latest);
      const removed: string[] = [];
      const failed: string[] = [];
      const disconnected: string[] = [];
      const disconnectUnverified: string[] = [];
      for (const userId of new Set(userIds)) {
        if (userId === latest.ownerId || userId === guild.id) {
          failed.push(userId);
          continue;
        }
        try {
          // A user ID must never be resolved as a role ID by the overwrite manager.
          if (!latest.invitedUserIds.includes(userId)) {
            const member = await guild.members.fetch({
              user: userId,
              force: true,
            });
            if (member.user.bot) {
              failed.push(userId);
              continue;
            }
          }
          await channel.permissionOverwrites.edit(
            userId,
            { Connect: false },
            { type: OverwriteType.Member }
          );
          removed.push(userId);
        } catch {
          failed.push(userId);
          continue;
        }
        try {
          const member = await guild.members.fetch(userId);
          if (member.voice?.channelId === latest.channelId) {
            await member.voice.setChannel(null);
            disconnected.push(userId);
          }
        } catch (error) {
          if (discordErrorCode(error) !== 10007)
            disconnectUnverified.push(userId);
        }
      }
      const updated = await this.delegate().update({
        where: { channelId: latest.channelId },
        data: {
          invitedUserIds: latest.invitedUserIds.filter(
            (id) => !removed.includes(id)
          ),
        },
      });
      return {
        record: updated,
        removed,
        failed,
        disconnected,
        disconnectUnverified,
      };
    });
  }

  public async setUserLimit(
    record: TemporaryVoiceChannelRecord,
    guild: Guild,
    userLimit: number
  ) {
    if (!Number.isInteger(userLimit) || userLimit < 0 || userLimit > 99)
      throw new Error("Invalid voice channel limit");
    return this.mutate(record, guild, async (latest) => {
      const channel = await this.requireVoiceChannel(guild, latest);
      await channel.setUserLimit(userLimit);
    });
  }

  public async getVoiceChannel(
    guild: Guild,
    record: TemporaryVoiceChannelRecord
  ): Promise<VoiceChannel | null> {
    if (record.guildId !== guild.id)
      throw new Error("Temporary voice guild mismatch");
    const channel = await this.fetchVoiceChannel(guild, record.channelId);
    if (channel && channel.parentId !== record.categoryId)
      throw new Error("Temporary voice channel category mismatch");
    return channel;
  }

  public getScheduledExpiryDelay(channelId: string): number | null {
    return this.scheduledExpiryDelays.get(channelId) ?? null;
  }

  private schedule(record: TemporaryVoiceChannelRecord, guild: Guild) {
    this.clearTimers(record.channelId);
    const expiresIn = Math.max(0, record.expiresAt.getTime() - Date.now());
    this.scheduleExpiry(record, guild, expiresIn);

    if (record.autoLockAt && !record.locked) {
      // Also process overdue locks recovered after a restart.
      const autoLockTimer = setTimeout(
        () => {
          void this.autoLockIfDue(record, guild).catch((error) =>
            console.error(
              `[temp-voice] auto-lock failed channel=${record.channelId}`,
              error
            )
          );
        },
        Math.max(0, record.autoLockAt.getTime() - Date.now())
      );
      autoLockTimer.unref?.();
      this.autoLockTimers.set(record.channelId, autoLockTimer);
    }
  }

  private scheduleExpiry(
    record: TemporaryVoiceChannelRecord,
    guild: Guild,
    delay: number
  ) {
    const previous = this.timers.get(record.channelId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      void this.expireIfDue(record, guild, timer).catch((error) => {
        console.error(
          `[temp-voice] expiry deletion unverified channel=${record.channelId} code=${discordErrorCode(error) ?? "other"}`
        );
        // Every retry performs a fresh exact-record and Discord verification first.
        if (this.timers.get(record.channelId) === timer)
          this.scheduleExpiry(record, guild, 60_000);
      });
    }, delay);
    timer.unref?.();
    this.timers.set(record.channelId, timer);
    this.scheduledExpiryDelays.set(record.channelId, delay);
  }

  /** Timer callbacks must revalidate expiry and generation after queue admission. */
  private async expireIfDue(
    record: TemporaryVoiceChannelRecord,
    guild: Guild,
    timer: NodeJS.Timeout
  ): Promise<void> {
    await this.serialize(guild.id, record.ownerId, async () => {
      if (this.timers.get(record.channelId) !== timer) return;
      const latest = await this.findExact(guild.id, record.channelId);
      if (this.timers.get(record.channelId) !== timer) return;
      if (!latest || latest.ownerId !== record.ownerId) {
        this.clearTimers(record.channelId);
        return;
      }
      const remaining = latest.expiresAt.getTime() - Date.now();
      if (remaining > 0) {
        this.scheduleExpiry(latest, guild, remaining);
        return;
      }
      await this.deleteRecordUnlocked(latest, guild);
    });
  }

  private async autoLockIfDue(
    record: TemporaryVoiceChannelRecord,
    guild: Guild
  ) {
    await this.serialize(guild.id, record.ownerId, async () => {
      const latest = await this.findExact(guild.id, record.channelId);
      if (
        !latest ||
        latest.ownerId !== record.ownerId ||
        latest.locked ||
        !latest.autoLockAt ||
        latest.autoLockAt.getTime() > Date.now() ||
        latest.expiresAt.getTime() <= Date.now()
      )
        return;
      const channel = await this.getVoiceChannel(guild, latest);
      if (channel) await this.setLocked(latest, guild, true);
    });
  }

  private async deleteRecordUnlocked(
    record: TemporaryVoiceChannelRecord,
    guild: Guild
  ): Promise<void> {
    const channel = await this.getVoiceChannel(guild, record);
    if (channel) {
      try {
        await channel.delete();
      } catch (error) {
        if (discordErrorCode(error) !== 10003) {
          console.error(
            `[temp-voice] delete uncertain guild=${record.guildId} channel=${record.channelId}`
          );
          throw error;
        }
      }
    }
    await this.delegate().delete({ where: { channelId: record.channelId } });
    this.clearTimers(record.channelId);
  }

  private clearTimers(channelId: string) {
    const expiryTimer = this.timers.get(channelId);
    if (expiryTimer) clearTimeout(expiryTimer);
    this.timers.delete(channelId);
    this.scheduledExpiryDelays.delete(channelId);

    const autoLockTimer = this.autoLockTimers.get(channelId);
    if (autoLockTimer) clearTimeout(autoLockTimer);
    this.autoLockTimers.delete(channelId);
  }

  private async requireVoiceChannel(
    guild: Guild,
    record: TemporaryVoiceChannelRecord
  ): Promise<VoiceChannel> {
    const channel = await this.getVoiceChannel(guild, record);
    if (!channel) {
      throw new Error(
        `Temporary voice channel ${record.channelId} was not found.`
      );
    }
    return channel;
  }

  private async fetchVoiceChannel(
    guild: Guild,
    channelId: string
  ): Promise<VoiceChannel | null> {
    if (!guild.channels.fetch) {
      throw new Error(
        `Cannot verify temporary voice channel ${channelId}: channel fetch unavailable`
      );
    }
    try {
      const fetched = await guild.channels.fetch(channelId, { force: true });
      if (!fetched)
        throw new Error(
          `Temporary voice channel ${channelId} could not be verified`
        );
      if (
        fetched.id !== channelId ||
        fetched.guild.id !== guild.id ||
        fetched.type !== ChannelType.GuildVoice
      )
        throw new Error(
          `Temporary voice channel ${channelId} ownership or type mismatch`
        );
      return fetched;
    } catch (error) {
      if (discordErrorCode(error) === 10003) return null;
      throw error;
    }
  }

  private async fetchGuild(
    client: Client,
    guildId: string
  ): Promise<Guild | null> {
    const cached = client.guilds.cache.get(guildId);
    if (cached) return cached;
    return client.guilds.fetch(guildId).catch(() => null);
  }

  private everyoneRoleId(guild: Guild): string {
    return guild.roles.everyone?.id ?? guild.id;
  }

  private delegate(): TemporaryVoiceChannelDelegate {
    return (
      prismaClient as unknown as {
        temporaryVoiceChannel: TemporaryVoiceChannelDelegate;
      }
    ).temporaryVoiceChannel;
  }
}
