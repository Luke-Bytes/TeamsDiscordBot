import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  MessageFlags,
  AutocompleteInteraction,
  GuildMember,
} from "discord.js";
import { randomUUID } from "node:crypto";
import { AnniClass } from "@prisma/client";
import { Channels } from "../Channels";
import { GameInstance } from "../database/GameInstance";
import { GameRecoveryCoordinator } from "../logic/ActiveGameRecovery";
import { normalPickingBlockReason } from "../logic/EventPickingOwnership";
import { formatGameDiagnostics } from "../logic/GameDiagnostics";
import {
  applyRepair,
  describeRepair,
  GameRepair,
  repairFindings,
  repairFingerprint,
  selectionMethods,
} from "../logic/GameRepair";
import { DraftTeamPickingSession } from "../logic/teams/DraftTeamPickingSession";
import { RandomTeamPickingSession } from "../logic/teams/RandomTeamPickingSession";
import { redactAuditValue } from "../util/CommandAuditLog";
import { fetchGuildMember } from "../util/DiscordFailures";
import { DiscordUtil } from "../util/DiscordUtil";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { Command } from "./CommandInterface";
import type TeamCommand from "./TeamCommand";
import {
  buildFixGameCommand,
  fixGameSuggestions,
  formatFixGameStatus,
  legacyRepairPaths,
  resolveDraftRepair,
} from "./FixGamePresentation";

const PREFIX = "fix-game-confirm:";
const CANCEL = "fix-game-cancel:";
const TTL = 120_000;
const MAX_PENDING = 32;
type Pending = {
  user: string;
  guild: string;
  message: string;
  token: string;
  expires: number;
  fingerprint: string;
  session: TeamCommand["teamPickingSession"];
  repair: GameRepair;
  reason: string;
};

export default class FixGameCommand implements Command {
  name = "fix-game";
  description =
    "Inspect or repair the current game without running the normal game workflow";
  buttonIds = [PREFIX, CANCEL];
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly teamCommand: TeamCommand) {}

  data = buildFixGameCommand(this.name, this.description);

  private async authorised(
    interaction: ChatInputCommandInteraction | ButtonInteraction
  ): Promise<boolean> {
    if (
      !interaction.guild ||
      interaction.guild.id !== Channels.gameFeed?.guild?.id
    )
      return false;
    try {
      const member = await fetchGuildMember(
        interaction.guild,
        interaction.user.id
      );
      return PermissionsUtil.hasRole(member ?? undefined, "organiserRole");
    } catch {
      return false;
    }
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, pending] of this.pending)
      if (pending.expires <= now) this.pending.delete(id);
  }

  private parse(interaction: ChatInputCommandInteraction): GameRepair {
    const group = interaction.options.getSubcommandGroup(false);
    const sub = interaction.options.getSubcommand();
    // Accept old registered paths during Discord's command propagation window.
    const action = group ? legacyRepairPaths[`${group}/${sub}`] : sub;
    const player = (key: string) =>
      group
        ? interaction.options.getUser(key, true).id
        : interaction.options.getString(key, true);
    switch (action) {
      case "clear-session":
      case "unfinalise":
      case "restore-prestart":
      case "reset-mvp":
      case "reset-captain-bans":
      case "no-elo":
        return { kind: action };
      case "finalise":
      case "start": {
        const method = interaction.options.getString("method");
        if (
          method &&
          !selectionMethods.includes(
            method as (typeof selectionMethods)[number]
          )
        )
          throw new Error("Invalid selection method.");
        return {
          kind: action,
          method: (method ?? undefined) as
            | (typeof selectionMethods)[number]
            | undefined,
        };
      }
      case "draft-pick":
        return { kind: "manual-pick", target: player("player") };
      case "repair-draft": {
        const team = interaction.options.getString("team");
        if (team === "RED" || team === "BLUE")
          return { kind: "set-turn", team };
        if (team) throw new Error("Invalid draft team.");
        if (group === "teams") return { kind: "resume" };
        return resolveDraftRepair(GameInstance.getInstance(), this.teamCommand);
      }
      case "add-mvp-vote":
        return {
          kind: "add-vote",
          voter: player("voter"),
          target: player("target"),
        };
      case "organiser-ban": {
        const operation = interaction.options.getString("action", true);
        const value = interaction.options
          .getString("class", true)
          .trim()
          .toUpperCase() as AnniClass;
        if (
          (operation !== "add" && operation !== "remove") ||
          !Object.values(AnniClass).includes(value)
        )
          throw new Error("Invalid class or action.");
        return { kind: "organiser-ban", action: operation, value };
      }
      default:
        throw new Error("Unknown repair operation.");
    }
  }

  async handleAutocomplete(
    interaction: AutocompleteInteraction
  ): Promise<void> {
    // Autocomplete is read-only and can fire on each keystroke. Use Discord's
    // interaction member payload; previews and confirmations still force-fetch.
    const member = interaction.member;
    const allowed =
      interaction.guildId === Channels.gameFeed?.guild?.id &&
      !!member &&
      (Array.isArray(member.roles)
        ? member.roles.includes(PermissionsUtil.config.roles.organiserRole)
        : PermissionsUtil.hasRole(member as GuildMember, "organiserRole"));
    if (!allowed) {
      await interaction.respond([]);
      return;
    }
    await interaction.respond(
      fixGameSuggestions(
        interaction,
        GameInstance.getInstance(),
        this.teamCommand
      )
    );
  }

  private inspect(game: GameInstance) {
    const session = this.teamCommand.teamPickingSession;
    const roster = (["RED", "BLUE", "UNDECIDED"] as const).map((team) => ({
      team,
      players: game.teams[team].map((p) => ({
        discordId: p.discordSnowflake,
        ign: p.ignUsed,
        captain: !!p.captain,
        draftSlot: p.draftSlotPlacement,
      })),
    }));
    return {
      diagnostics: formatGameDiagnostics(game),
      match: game.gameId,
      announced: game.announced,
      startStatus: game.getGameStartStatus(),
      endStatus: game.endWorkflowStatus,
      finished: game.isFinished,
      restarting: game.isRestarting,
      startTime: game.startTime,
      endTime: game.endTime,
      winner: game.gameWinner,
      selectionMethod: game.teamsDecidedBy,
      roster,
      lateSignups: [...game.lateSignups],
      session: session
        ? {
            type: session.constructor.name,
            state: session.state,
            draft:
              session instanceof DraftTeamPickingSession &&
              !game.scenarios.selectedId
                ? session.inspectRepairProgress()
                : undefined,
            proposed:
              session instanceof RandomTeamPickingSession
                ? Object.fromEntries(
                    Object.entries(session.proposedTeams).map(
                      ([team, players]) => [
                        team,
                        players.map((p) => p.discordSnowflake),
                      ]
                    )
                  )
                : undefined,
          }
        : null,
      mvp: {
        totals: game.mvpVotes,
        voters: game.getMvpVoterIds(),
        red: game.MVPPlayerRed,
        blue: game.MVPPlayerBlue,
      },
      bans: {
        mode: game.classBanMode,
        limit: game.classBanLimit,
        organiser: game.settings.organiserBannedClasses,
        shared: game.settings.sharedCaptainBannedClasses,
        opponent: game.settings.nonSharedCaptainBannedClasses,
        ...game.exportRecoveryMetadata(),
      },
      findings: repairFindings(game, session),
    };
  }

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    this.prune();
    if (!(await this.authorised(interaction))) {
      await interaction.reply({
        content:
          "Only verified organisers in the configured game guild may use this command.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const game = GameInstance.getInstance();
    const sub = interaction.options.getSubcommand();
    if (sub === "inspect" || sub === "validate") {
      const findings = repairFindings(
        game,
        this.teamCommand.teamPickingSession
      );
      await interaction.reply({
        content:
          sub === "inspect"
            ? formatFixGameStatus(game, this.teamCommand)
            : findings.length
              ? findings.join("\n")
              : "No supported in-memory inconsistencies detected. Persistence was not queried.",
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
        ...(sub === "inspect"
          ? {
              files: [
                new AttachmentBuilder(
                  Buffer.from(JSON.stringify(this.inspect(game), null, 2)),
                  { name: "game-repair-inspection.json" }
                ),
              ],
            }
          : {}),
      });
      return;
    }
    try {
      const repair = this.parse(interaction);
      const reason = interaction.options.getString("reason", true).trim();
      if (reason.length < 3 || reason.length > 200)
        throw new Error("A repair reason of 3–200 characters is required.");
      const change = describeRepair(game, this.teamCommand, repair);
      const token = game.getLifecycleToken();
      const session = this.teamCommand.teamPickingSession;
      const fingerprint = repairFingerprint(game, session);
      const nonce = randomUUID();
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(PREFIX + nonce)
          .setLabel("Confirm repair")
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(CANCEL + nonce)
          .setLabel("Cancel")
          .setStyle(ButtonStyle.Secondary)
      );
      const message = await DiscordUtil.replyWithMessage(interaction, {
        content: `**Emergency repair preview — no changes made**\n${change}\nMatch: ${game.gameId}\nConfirm within 2 minutes. Discord roles/messages are not reconciled by these repairs.`,
        flags: MessageFlags.Ephemeral,
        components: [row],
        allowedMentions: { parse: [] },
      });
      if (!message) return;
      this.prune();
      if (this.pending.size >= MAX_PENDING) {
        const oldest = this.pending.keys().next().value;
        if (oldest) this.pending.delete(oldest);
      }
      this.pending.set(nonce, {
        user: interaction.user.id,
        guild: interaction.guildId!,
        message: message.id,
        token,
        expires: Date.now() + TTL,
        fingerprint,
        session,
        repair,
        reason: redactAuditValue(reason),
      });
    } catch (error) {
      if (!interaction.replied && !interaction.deferred)
        await interaction.reply({
          content: `No changes made: ${error instanceof Error ? error.message : "Preview failed."}`,
          flags: MessageFlags.Ephemeral,
        });
      else console.warn("event=game.fix.preview outcome=failed");
    }
  }

  async handleButtonPress(interaction: ButtonInteraction): Promise<void> {
    this.prune();
    const confirm = interaction.customId.startsWith(PREFIX);
    const cancel = interaction.customId.startsWith(CANCEL);
    const nonce = interaction.customId.slice(
      (confirm ? PREFIX : CANCEL).length
    );
    const pending = this.pending.get(nonce);
    if (
      (!confirm && !cancel) ||
      !pending ||
      pending.user !== interaction.user.id ||
      pending.guild !== interaction.guildId ||
      pending.message !== interaction.message.id
    ) {
      await interaction.reply({
        content:
          "This repair confirmation is expired, invalid or belongs to another organiser.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    // Claim before the first await; never allow a second attempt even if Discord fails.
    this.pending.delete(nonce);
    let changed = false;
    let result = "Repair cancelled. No changes made.";
    try {
      await interaction.deferUpdate();
      if (!(await this.authorised(interaction)))
        throw new Error("Organiser access could not be verified.");
      if (Date.now() >= pending.expires)
        throw new Error("Confirmation expired.");
      if (confirm) {
        const verify = () => {
          const game = GameInstance.getInstance();
          const session = this.teamCommand.teamPickingSession;
          if (
            game.getLifecycleToken() !== pending.token ||
            session !== pending.session ||
            repairFingerprint(game, session) !== pending.fingerprint
          )
            throw new Error(
              "Game changed since preview. Inspect and create a new preview."
            );
          return game;
        };
        const repair = pending.repair;
        if (repair.kind === "manual-pick") {
          // Claim normal roster admission synchronously at the idle boundary.
          // The counted queue owns the pick and all its asynchronous presentation.
          result = await GameRecoveryCoordinator.runIdleRepair(() =>
            this.teamCommand.runRosterOperation(async () => {
              const blocked = await normalPickingBlockReason(
                interaction.guildId ?? undefined
              );
              if (blocked) throw new Error(blocked);
              const game = verify();
              const change = describeRepair(game, this.teamCommand, repair);
              const session = this.teamCommand
                .teamPickingSession as DraftTeamPickingSession;
              const warning = await session.repairPick(game, repair.target);
              changed = true;
              return warning
                ? `Applied with warning: ${warning}`
                : `Applied: ${change}`;
            })
          );
        } else if (repair.kind === "resume" || repair.kind === "set-turn") {
          result = await GameRecoveryCoordinator.runIdleRepair(() =>
            this.teamCommand.runRosterOperation(async () => {
              const blocked = await normalPickingBlockReason(
                interaction.guildId ?? undefined
              );
              if (blocked) throw new Error(blocked);
              const change = applyRepair(verify(), this.teamCommand, repair);
              changed = true;
              return `Applied: ${change}`;
            })
          );
        } else {
          result = GameRecoveryCoordinator.runIdleRepair(() => {
            const game = verify();
            const change = applyRepair(game, this.teamCommand, repair);
            changed = true;
            return `Applied: ${change}\nCheck Discord roles and messages before continuing; no Discord projection was changed.`;
          });
        }
      }
    } catch (error) {
      result = changed
        ? "Repair applied; inspect current game state."
        : `No changes made: ${error instanceof Error ? error.message : "Repair rejected."}`;
    }
    console.info(
      `event=game.fix ${JSON.stringify({
        user: pending.user,
        guild: pending.guild,
        match: pending.token,
        operation: pending.repair,
        reason: pending.reason,
        outcome: changed ? "applied" : cancel ? "cancelled" : "rejected",
        result,
      })}`
    );
    if (interaction.deferred || interaction.replied) {
      try {
        await interaction.editReply({
          content: result,
          components: [],
          allowedMentions: { parse: [] },
        });
      } catch {
        console.warn(
          `event=game.fix.response outcome=failed match=${pending.token} applied=${changed}`
        );
      }
    }
  }
}
