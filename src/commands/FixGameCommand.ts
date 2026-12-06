import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  MessageFlags,
  SlashCommandBuilder,
  SlashCommandSubcommandBuilder,
} from "discord.js";
import { randomUUID } from "node:crypto";
import { AnniClass } from "@prisma/client";
import { Channels } from "../Channels";
import { GameInstance } from "../database/GameInstance";
import { GameRecoveryCoordinator } from "../logic/ActiveGameRecovery";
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

const PREFIX = "fix-game-confirm:";
const CANCEL = "fix-game-cancel:";
const TTL = 120_000;
const MAX_PENDING = 32;
const reasonOption = (s: SlashCommandSubcommandBuilder) =>
  s.addStringOption((o) =>
    o
      .setName("reason")
      .setDescription("Why this emergency repair is necessary")
      .setMinLength(3)
      .setMaxLength(200)
      .setRequired(true)
  );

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
    "Emergency developer maintenance of the current game (not normal organiser workflow)";
  buttonIds = [PREFIX, CANCEL];
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly teamCommand: TeamCommand) {}

  data = new SlashCommandBuilder()
    .setName(this.name)
    .setDescription(this.description)
    .addSubcommand((s) =>
      s
        .setName("inspect")
        .setDescription("Inspect current game and sanitised recovery details")
    )
    .addSubcommand((s) =>
      s
        .setName("validate")
        .setDescription(
          "Check in-memory game consistency without changing anything"
        )
    )
    .addSubcommandGroup((g) =>
      g
        .setName("teams")
        .setDescription("Emergency team selection repairs")
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("clear-session")
              .setDescription(
                "Clear a stale session only if no draft picks would be lost"
              )
          )
        )
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("unfinalise")
              .setDescription("Remove finalisation marker, keeping assignments")
          )
        )
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("resume")
              .setDescription(
                "Re-arm an ordinary interrupted draft turn without changing picks"
              )
          )
        )
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("finalise")
              .setDescription(
                "Finalise completed teams or restore a missing selection method on a started game"
              )
          ).addStringOption((o) =>
            o
              .setName("method")
              .setDescription(
                "Actual selection method; omit for a completed pre-start draft session"
              )
              .addChoices(...selectionMethods.map((m) => ({ name: m, value: m })))
          )
        )
    )
    .addSubcommandGroup((g) =>
      g
        .setName("draft")
        .setDescription("Emergency ordinary draft progression")
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("pick")
              .setDescription(
                "Pick an eligible player on behalf of the current captain"
              )
          ).addUserOption((o) =>
            o
              .setName("player")
              .setDescription("Player in the current draft pool")
              .setRequired(true)
          )
        )
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("set-turn")
              .setDescription(
                "Restore the turn only if the recorded draft order proves it"
              )
          ).addStringOption((o) =>
            o
              .setName("team")
              .setDescription("Expected team")
              .setRequired(true)
              .addChoices(
                { name: "Red", value: "RED" },
                { name: "Blue", value: "BLUE" }
              )
          )
        )
    )
    .addSubcommandGroup((g) =>
      g
        .setName("state")
        .setDescription("Conservative lifecycle repair")
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("start")
              .setDescription("Mark the game started without moving players or running game start")
          ).addStringOption((o) =>
            o
              .setName("method")
              .setDescription("Actual selection method, only if missing")
              .addChoices(...selectionMethods.map((m) => ({ name: m, value: m })))
          )
        )
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("restore-prestart")
              .setDescription(
                "Restore pre-start only if the match has not actually started"
              )
          )
        )
    )
    .addSubcommandGroup((g) =>
      g
        .setName("mvp")
        .setDescription("Emergency MVP voting corrections")
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("reset")
              .setDescription("Reset all votes and recorded voters")
          )
        )
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("add-vote")
              .setDescription("Record a verified missing vote")
          )
            .addUserOption((o) =>
              o
                .setName("voter")
                .setDescription("Registered voter")
                .setRequired(true)
            )
            .addUserOption((o) =>
              o
                .setName("target")
                .setDescription("Eligible teammate")
                .setRequired(true)
            )
        )
    )
    .addSubcommandGroup((g) =>
      g
        .setName("bans")
        .setDescription("Emergency pre-start class ban corrections")
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("reset-captains")
              .setDescription(
                "Reset captain bans, counts and locks before announcement"
              )
          )
        )
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("organiser")
              .setDescription(
                "Add or remove an organiser ban before announcement"
              )
          )
            .addStringOption((o) =>
              o
                .setName("action")
                .setDescription("Add or remove")
                .setRequired(true)
                .addChoices(
                  { name: "Add", value: "add" },
                  { name: "Remove", value: "remove" }
                )
            )
            .addStringOption((o) =>
              o
                .setName("class")
                .setDescription("Exact class name (e.g. SNIPER)")
                .setRequired(true)
            )
        )
    )
    .addSubcommandGroup((g) =>
      g
        .setName("settings")
        .setDescription("Emergency rating protection")
        .addSubcommand((s) =>
          reasonOption(
            s
              .setName("no-elo")
              .setDescription(
                "Make the game explicitly unrated; disable Double Elo"
              )
          )
        )
    );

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
    const group = interaction.options.getSubcommandGroup();
    const sub = interaction.options.getSubcommand();
    switch (`${group}/${sub}`) {
      case "teams/clear-session":
        return { kind: "clear-session" };
      case "teams/unfinalise":
        return { kind: "unfinalise" };
      case "teams/resume":
        return { kind: "resume" };
      case "teams/finalise":
      case "state/start": {
        const method = interaction.options.getString("method");
        if (
          method &&
          !selectionMethods.includes(method as (typeof selectionMethods)[number])
        )
          throw new Error("Invalid selection method.");
        return {
          kind: sub === "start" ? "start" : "finalise",
          method: (method ?? undefined) as
            | (typeof selectionMethods)[number]
            | undefined,
        };
      }
      case "draft/pick":
        return {
          kind: "manual-pick",
          target: interaction.options.getUser("player", true).id,
        };
      case "draft/set-turn": {
        const team = interaction.options.getString("team", true);
        if (team !== "RED" && team !== "BLUE")
          throw new Error("Invalid draft team.");
        return { kind: "set-turn", team };
      }
      case "state/restore-prestart":
        return { kind: "restore-prestart" };
      case "mvp/reset":
        return { kind: "reset-mvp" };
      case "mvp/add-vote":
        return {
          kind: "add-vote",
          voter: interaction.options.getUser("voter", true).id,
          target: interaction.options.getUser("target", true).id,
        };
      case "bans/reset-captains":
        return { kind: "reset-captain-bans" };
      case "bans/organiser": {
        const action = interaction.options.getString("action", true);
        const value = interaction.options
          .getString("class", true)
          .trim()
          .toUpperCase() as AnniClass;
        if (
          (action !== "add" && action !== "remove") ||
          !Object.values(AnniClass).includes(value)
        )
          throw new Error("Invalid class or action.");
        return { kind: "organiser-ban", action, value };
      }
      case "settings/no-elo":
        return { kind: "no-elo" };
      default:
        throw new Error("Unknown repair operation.");
    }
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
            ? formatGameDiagnostics(game)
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
