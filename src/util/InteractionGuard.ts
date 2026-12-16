import {
  Interaction,
  ApplicationCommandOptionType,
  GuildMember,
  MessageFlags,
} from "discord.js";
import { PermissionsUtil } from "./PermissionsUtil";
import { MessageSafetyUtil } from "./MessageSafetyUtil";

type RateState = {
  lastAction: number;
  recentHistory: Array<{ key: string; time: number }>;
  cooldownUntil: number;
  cooldownLevel: number;
  lastViolationAt: number;
};

export class InteractionGuard {
  private readonly rateState = new Map<string, RateState>();
  private nextCleanupAt = 0;

  private static readonly repeatedCommandWindowMs = 10_000;
  private static readonly repeatedCommandLimit = 3;
  private static readonly uniqueCommandWindowMs = 15_000;
  private static readonly uniqueCommandLimit = 5;
  private static readonly baseCooldownMs = 15_000;
  private static readonly cooldownEscalationWindowMs = 120_000;

  public async checkRateLimit(interaction: Interaction): Promise<boolean> {
    if (!("user" in interaction)) return true;
    // Autocomplete fires once per focused-field update while someone types.
    // Treating those read-only suggestions as command submissions makes a
    // normal search trigger the repeated-command cooldown.
    if (
      interaction.isAutocomplete?.() &&
      interaction.commandName === "game-request"
    )
      return true;
    const userId = interaction.user.id;
    if (interaction.inGuild?.()) {
      const member = interaction.member as GuildMember | undefined;
      if (PermissionsUtil.hasRole(member, "organiserRole")) {
        return true;
      }
    }

    const now = Date.now();
    // Only discard users whose history, cooldown and escalation window
    // are all inactive. Keep long escalated cooldowns even after 120s.
    if (now >= this.nextCleanupAt) {
      this.nextCleanupAt = now + InteractionGuard.cooldownEscalationWindowMs;
      for (const [id, entry] of this.rateState) {
        if (
          entry.cooldownUntil <= now &&
          now - entry.lastViolationAt >
            InteractionGuard.cooldownEscalationWindowMs &&
          now - entry.lastAction > InteractionGuard.uniqueCommandWindowMs &&
          entry.recentHistory.every(
            (action) =>
              now - action.time > InteractionGuard.uniqueCommandWindowMs
          )
        ) {
          this.rateState.delete(id);
        }
      }
    }
    const state: RateState = this.rateState.get(userId) ?? {
      lastAction: 0,
      recentHistory: [],
      cooldownUntil: 0,
      cooldownLevel: 0,
      lastViolationAt: 0,
    };

    if (state.cooldownUntil > now) {
      this.rateState.set(userId, state);
      console.log(
        `[RateLimit] Cooldown hit user=${userId} remaining=${Math.ceil(
          (state.cooldownUntil - now) / 1000
        )}s`
      );
      await this.replyRateLimit(
        interaction,
        `You are sending commands too fast! Please wait ${Math.ceil(
          (state.cooldownUntil - now) / 1000
        )}s.`
      );
      return false;
    }

    const key = this.getInteractionKey(interaction);
    if (key) {
      state.recentHistory = state.recentHistory.filter(
        (entry) => now - entry.time <= InteractionGuard.uniqueCommandWindowMs
      );
      const recentSame = state.recentHistory.filter(
        (entry) =>
          entry.key === key &&
          now - entry.time <= InteractionGuard.repeatedCommandWindowMs
      );
      const uniqueKeys = new Set(state.recentHistory.map((entry) => entry.key));
      const repeatedViolation =
        recentSame.length >= InteractionGuard.repeatedCommandLimit;
      const uniqueViolation =
        uniqueKeys.size >= InteractionGuard.uniqueCommandLimit &&
        !uniqueKeys.has(key);
      if (repeatedViolation || uniqueViolation) {
        if (
          now - state.lastViolationAt >
          InteractionGuard.cooldownEscalationWindowMs
        ) {
          state.cooldownLevel = 1;
        } else {
          state.cooldownLevel += 1;
        }
        state.lastViolationAt = now;
        state.cooldownUntil =
          now + InteractionGuard.baseCooldownMs * state.cooldownLevel;
        this.rateState.set(userId, state);
        console.log(
          `[RateLimit] Cooldown applied user=${userId} level=${state.cooldownLevel} duration=${Math.ceil(
            (state.cooldownUntil - now) / 1000
          )}s`
        );
        await this.replyRateLimit(
          interaction,
          `You are sending commands too fast! Please wait ${Math.ceil(
            (state.cooldownUntil - now) / 1000
          )}s.`
        );
        return false;
      }
      state.recentHistory.push({ key, time: now });
    }

    state.lastAction = now;
    this.rateState.set(userId, state);
    return true;
  }

  public async checkInputSafety(interaction: Interaction): Promise<boolean> {
    if (!interaction.isChatInputCommand?.() && !interaction.isModalSubmit?.())
      return true;
    const unsafeInputs: string[] = [];
    type OptionLike = {
      type: ApplicationCommandOptionType;
      value?: unknown;
      options?: ReadonlyArray<OptionLike>;
    };
    const collectStrings = (opts: ReadonlyArray<OptionLike>) => {
      for (const opt of opts) {
        if (
          opt.type === ApplicationCommandOptionType.Subcommand ||
          opt.type === ApplicationCommandOptionType.SubcommandGroup
        ) {
          if (opt.options?.length) collectStrings(opt.options);
          continue;
        }
        if (
          opt.type === ApplicationCommandOptionType.String &&
          typeof opt.value === "string"
        ) {
          unsafeInputs.push(opt.value);
        }
      }
    };
    if (interaction.isChatInputCommand())
      collectStrings(interaction.options?.data ?? []);
    else if (interaction.isModalSubmit()) {
      for (const field of interaction.fields?.fields?.values() ?? []) {
        if (typeof field.value === "string") unsafeInputs.push(field.value);
      }
    }
    for (const input of unsafeInputs) {
      const validation = MessageSafetyUtil.validateUserInput(input);
      if (!validation.valid) {
        // Never log the rejected free-form value: it may contain private data or keys.
        console.log(
          `[Filter] Blocked unsafe input user=${interaction.user.id}`
        );
        await interaction.reply({
          flags: MessageFlags.Ephemeral,
          content:
            validation.feedback ??
            "Please remove slurs or mass mentions and try again.",
        });
        return false;
      }
    }
    return true;
  }

  private async replyRateLimit(
    interaction: Interaction,
    message: string
  ): Promise<void> {
    if (interaction.isAutocomplete?.()) {
      try {
        await interaction.respond([]);
      } catch {
        // ignore autocomplete rate-limit response failures
      }
      return;
    }
    if (!interaction.isRepliable()) return;
    if (interaction.replied || interaction.deferred) return;
    try {
      await interaction.reply({
        content: message,
        flags: MessageFlags.Ephemeral,
      });
    } catch {
      // ignore rate-limit reply failures
    }
  }

  private getInteractionKey(interaction: Interaction): string | null {
    if (interaction.isChatInputCommand?.()) return interaction.commandName;
    if (interaction.isMessageContextMenuCommand?.())
      return interaction.commandName;
    if (interaction.isUserContextMenuCommand?.())
      return interaction.commandName;
    if (interaction.isAutocomplete?.()) return interaction.commandName;
    // Rotating session tokens must not bypass repeated-action limits.
    const key = (id: string) =>
      id.match(/^(ux:[a-z]+:[a-z-]+:)[a-f0-9]{24}$/)?.[1] ?? id;
    if (interaction.isButton?.()) return `button:${key(interaction.customId)}`;
    if (interaction.isStringSelectMenu?.())
      return `select:${key(interaction.customId)}`;
    if (interaction.isUserSelectMenu?.())
      return `user-select:${key(interaction.customId)}`;
    if (interaction.isModalSubmit?.())
      return `modal:${key(interaction.customId)}`;
    return null;
  }
}
