import {
  ButtonInteraction,
  Message,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  TextChannel,
} from "discord.js";
import {
  TeamPickingResponse,
  TeamPickingSession,
  TeamPickingSessionState,
} from "./TeamPickingSession";
import { Channels } from "../../Channels";
import { isEventDraftMessage } from "../EventPickingOwnership";
import { CurrentGameManager } from "../CurrentGameManager";
import { PlayerInstance } from "../../database/PlayerInstance";
import { Team } from "@prisma/client";
import { ConfigManager } from "../../ConfigManager";
import { EloUtil } from "../../util/EloUtil";
import { escapeIgn } from "../../util/Utils";
import {
  resolveDraftPickFallback,
  normalizeDraftIgn,
} from "./DraftPickFeedback";
import { addPlayerListFields } from "../../util/PlayerListFields";
import { PrismaUtils } from "../../util/PrismaUtils";
import {
  bestEffortPresentation,
  withObsoleteMessageGuard,
} from "../../util/DiscordFailures";
import TeamCommand from "../../commands/TeamCommand";
import { GameInstance } from "../../database/GameInstance";
import { GameRecoveryCoordinator } from "../ActiveGameRecovery";
import type { DraftRecoveryProgress } from "../ActiveGameRecovery";

export class DraftTeamPickingSession extends TeamPickingSession {
  state: TeamPickingSessionState = "inProgress";

  finishedPicking = false;

  proposedTeams: Record<Team | "UNDECIDED", PlayerInstance[]> = {
    RED: [],
    BLUE: [],
    UNDECIDED: [],
  };
  redCaptain?: PlayerInstance;
  blueCaptain?: PlayerInstance;

  turn?: Team;

  embedMessage?: Message<boolean>;
  finalizeMessage?: Message<boolean>;
  lateSignups: PlayerInstance[] = [];
  latePickingStarted = false;
  private lateDraftableWindow = 0;
  private lateDraftableBonus = 0;
  private pickCounts: Record<Team, number> = { RED: 0, BLUE: 0 };
  private pickWarningTimeout?: NodeJS.Timeout;
  private pickAutoTimeout?: NodeJS.Timeout;
  private pickDmTimeout?: NodeJS.Timeout;
  private readonly mode: "draft" | "snake";
  // Turn cursor advances only when a pick leaves another turn to play.
  private totalPicksMade = 0;
  private completedWithoutAdvance = 0;
  private firstPickTeam?: Team;
  private pendingVeto?: { target: string; affected: Team };
  private turnRevision = 0;

  /** Read-only power eligibility for the currently active, ordinary draft turn. */
  public wildcardTurn() {
    const own = this.turn
      ? this.proposedTeams[this.turn].filter((p) => !p.captain)
      : [];
    const next =
      this.mode === "draft" || !this.firstPickTeam
        ? this.turn === "RED"
          ? "BLUE"
          : "RED"
        : Math.floor((this.totalPicksMade + 2) / 2) % 2 === 0
          ? this.firstPickTeam
          : this.firstPickTeam === "RED"
            ? "BLUE"
            : "RED";
    return {
      team: this.turn,
      index: this.totalPicksMade,
      owner: this.getTurnCaptain()?.discordSnowflake,
      next,
      own: own.map((p) => p.discordSnowflake),
      pool: this.proposedTeams.UNDECIDED.map((p) => p.discordSnowflake),
    };
  }

  public async useWildcardVeto(
    actorId: string,
    targetId: string
  ): Promise<void> {
    const turn = this.wildcardTurn();
    if (
      this.state !== "inProgress" ||
      this.finishedPicking ||
      !turn.team ||
      turn.owner !== actorId ||
      turn.next === turn.team ||
      turn.pool.length < 4 ||
      !turn.pool.includes(targetId)
    )
      throw new Error("Veto is not legal for this next opposing turn.");
    this.pendingVeto = { target: targetId, affected: turn.next };
    if (Channels.teamPicking?.isSendable())
      await Channels.teamPicking.send(
        `🚫 ${turn.team} used Veto: ${escapeIgn(this.proposedTeams.UNDECIDED.find((p) => p.discordSnowflake === targetId)?.ignUsed ?? "Player")} cannot be selected by ${turn.next} on their next pick.`
      );
  }

  public async useWildcardSwap(
    actorId: string,
    fromId: string,
    toId: string
  ): Promise<void> {
    const turn = this.wildcardTurn();
    if (
      this.state !== "inProgress" ||
      this.finishedPicking ||
      !turn.team ||
      turn.owner !== actorId ||
      !turn.own.includes(fromId) ||
      !turn.pool.includes(toId)
    )
      throw new Error(
        "Switcheroo requires your own drafted non-captain and one undrafted player."
      );
    const own = this.proposedTeams[turn.team];
    const outgoing = own.find((p) => p.discordSnowflake === fromId)!;
    const incoming = this.proposedTeams.UNDECIDED.find(
      (p) => p.discordSnowflake === toId
    )!;
    own.splice(own.indexOf(outgoing), 1, incoming);
    this.proposedTeams.UNDECIDED.splice(
      this.proposedTeams.UNDECIDED.indexOf(incoming),
      1,
      outgoing
    );
    incoming.draftSlotPlacement = outgoing.draftSlotPlacement;
    outgoing.draftSlotPlacement = undefined;
    if (this.embedMessage)
      await withObsoleteMessageGuard("edit", this.embedMessage, () =>
        this.embedMessage!.edit(this.createDraftEmbed(false))
      );
    if (Channels.teamPicking?.isSendable())
      await Channels.teamPicking.send(
        `🔄 ${turn.team} used Switcheroo: returned ${escapeIgn(outgoing.ignUsed ?? "Player")} and received ${escapeIgn(incoming.ignUsed ?? "Player")}.`
      );
  }

  constructor(mode: "draft" | "snake" = "draft") {
    super();
    this.mode = mode;
  }

  public getState(): TeamPickingSessionState {
    return this.state;
  }

  /** Uncommitted draft choices survive as a paused, inspectable recovery record. */
  public exportRecoveryProgress(): DraftRecoveryProgress {
    const ids = (players: PlayerInstance[]) =>
      players.map((p) => p.discordSnowflake);
    // A target may already have been picked or withdrawn before the affected turn.
    // Only preserve a still-applicable veto; never mutate the live session here.
    const veto = this.pendingVeto;
    const pendingVeto =
      !this.finishedPicking &&
      veto &&
      this.proposedTeams.UNDECIDED.some(
        (p) => p.discordSnowflake === veto.target
      )
        ? { ...veto }
        : null;
    return {
      mode: this.mode,
      turn: this.turn ?? null,
      proposedTeams: {
        RED: ids(this.proposedTeams.RED),
        BLUE: ids(this.proposedTeams.BLUE),
        UNDECIDED: ids(this.proposedTeams.UNDECIDED),
      },
      lateSignups: ids(this.lateSignups),
      pendingVeto,
      finishedPicking: this.finishedPicking,
    };
  }

  public async initialize(interaction: TeamPickingResponse) {
    await this.start((content) => interaction.editReply({ content }));
  }

  /** Start independently of a command response; automatic starts need no interaction. */
  public async start(notify?: (content: string) => Promise<unknown>) {
    const reject = async (content: string) => {
      this.state = "cancelled";
      if (notify)
        await bestEffortPresentation("draft.rejected", () => notify(content));
    };
    const teamPickingChannel = Channels.teamPicking;
    const game = CurrentGameManager.getCurrentGame();

    this.proposedTeams.RED = [...game.teams.RED];
    this.proposedTeams.BLUE = [...game.teams.BLUE];
    this.proposedTeams.UNDECIDED = [...game.teams.UNDECIDED];
    this.redCaptain = game.getCaptainOfTeam("RED");
    this.blueCaptain = game.getCaptainOfTeam("BLUE");

    if (!this.redCaptain && !this.blueCaptain) {
      await reject(
        "The teams do not have captains. Please use `/captain set` to set the captains of the teams."
      );
      return;
    } else if (!this.redCaptain) {
      await reject(
        "Red team does not have a captain. Please use `/captain set` to set the captains of Red team."
      );
      return;
    } else if (!this.blueCaptain) {
      await reject(
        "Blue team does not have a captain. Please use `/captain set` to set the captains of Blue team."
      );
      return;
    }

    if (this.proposedTeams.UNDECIDED.length % 2 !== 0) {
      await reject(
        "Draft picking requires an even number of undecided players. Please add or remove a player before starting."
      );
      return;
    }

    const modeLabel =
      this.mode === "snake" ? "snake draft" : "draft team picking";
    if (!teamPickingChannel.isSendable()) {
      throw new Error("Cannot send messages in the team picking channel.");
    }

    // The initial draft embed is essential; do not acknowledge success until
    // it exists and the first turn (or completed proposal) is ready.
    this.embedMessage = await teamPickingChannel.send(
      this.createDraftEmbed(false)
    );
    await bestEffortPresentation("draft.instructions", () =>
      teamPickingChannel.send(
        `⚠️ Captains have **2 minutes** for their opening pick and **1 minute** for every pick after that. If time expires, random eligible player will be automatically picked. You'll get a DM with 1 minute remaining on your opening pick and a channel warning 15 seconds before any auto-pick.${
          this.mode === "snake" ? " Snake draft uses a 1-2-2-1 pick order." : ""
        }`
      )
    );

    this.turn = Math.random() < 0.5 ? "RED" : "BLUE";
    this.firstPickTeam = this.turn;
    await bestEffortPresentation("draft.first-turn", () =>
      teamPickingChannel.send(
        `**${this.turn === "RED" ? "Red" : "Blue"}** team has been randomly picked to select first.`
      )
    );

    // Two captains can already form complete teams without any picks.
    // Leave a reviewable proposal rather than arming an empty-pool timer.
    if (this.proposedTeams.UNDECIDED.length === 0) {
      this.finishedPicking = true;
      await bestEffortPresentation("draft.finalization.prompt", () =>
        this.sendFinalizationMessage(teamPickingChannel)
      );
    } else {
      await this.sendTurnMessage();
    }

    await bestEffortPresentation("draft.class-ban-reminder", () =>
      CurrentGameManager.sendClassBanReminders(game, "draft")
    );

    // The command was already deferred. Failure to report the successful
    // start must not cancel an otherwise working draft.
    if (notify)
      await bestEffortPresentation("draft.started", () =>
        notify(`Started a ${modeLabel} session in <#${teamPickingChannel.id}>`)
      );
  }

  private createDraftEmbed(finalized: boolean, finalizeFooter = true) {
    const redPlayers = this.proposedTeams.RED;
    const bluePlayers = this.proposedTeams.BLUE;
    const undecidedPlayers = this.proposedTeams.UNDECIDED;
    const lateDraftablePlayers = this.getLateDraftablePlayers();

    const getString = (players: PlayerInstance[], includeElo = false) => {
      const captain = players.filter((p) => p.captain)[0];
      const otherThanCaptain = players.filter((p) => !p.captain);

      const formatPlayer = (player: PlayerInstance) => {
        const safeIgnUsed = escapeIgn(player.ignUsed ?? "Unknown Player");
        const baseInfo = `${EloUtil.getEloEmoji(player.elo)} ${safeIgnUsed}`;
        return includeElo
          ? `${baseInfo} ${EloUtil.getEloFormatted(player)}`
          : baseInfo;
      };

      const entries = otherThanCaptain.map(formatPlayer);
      if (captain) entries.unshift(`**${formatPlayer(captain)}**`);
      return entries;
    };

    const redEloMean = EloUtil.calculateMeanElo(redPlayers);
    const blueEloMean = EloUtil.calculateMeanElo(bluePlayers);
    const undecidedEloMean = EloUtil.calculateMeanElo(undecidedPlayers);

    const embed = new EmbedBuilder()
      .setColor("#0099ff")
      .setTitle(
        this.mode === "snake" ? "Snake Drafting Teams" : "Drafting Teams"
      );
    const lists = [
      {
        name: `🔵  Blue Team  [${bluePlayers.length}] 🔵`,
        entries: getString(bluePlayers),
        inline: true,
      },
      {
        name: `🔴  Red Team  [${redPlayers.length}] 🔴`,
        entries: getString(redPlayers),
        inline: true,
      },
    ];
    if (!finalized) {
      lists.push({
        name: `🟢 Up for Grabs [${undecidedPlayers.length}] 🟢`,
        entries: getString(undecidedPlayers, true),
        inline: true,
      });
    }
    // Preserve the even-count late draftability window.
    if (!finalized && lateDraftablePlayers.length > 0) {
      lists.push({
        name: ` 🕒 Late Signups  [${lateDraftablePlayers.length}]`,
        entries: lateDraftablePlayers.map((p) =>
          escapeIgn(p.ignUsed ?? "Unknown Player")
        ),
        inline: false,
      });
    }
    addPlayerListFields(embed, lists);

    if (finalized && finalizeFooter) {
      embed.setFooter({
        text: "Select an action below.",
      });
    } else {
      embed.setFooter({
        text: `Blue Team: ${blueEloMean}              Red Team: ${redEloMean}                      Up for Grabs: ${undecidedEloMean}`,
      });
    }

    if (
      CurrentGameManager.getCurrentGame().scenarios?.selectedId ===
      "captains-wildcards"
    ) {
      const power = CurrentGameManager.getCurrentGame().scenarios.snapshot()
        ?.data.wildcards as
        | { credits?: { RED: number; BLUE: number } }
        | undefined;
      embed.addFields({
        name: "Captain wildcards",
        value: `RED ${power?.credits?.RED ?? 1} · BLUE ${power?.credits?.BLUE ?? 1} remaining. Check captain DMs for powers.`,
      });
    }
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("draft-accept")
        .setLabel("Accept")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId("draft-cancel")
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Danger)
    );
    return { embeds: [embed], components: finalized ? [row] : [] };
  }

  public async handleInteraction(interaction: ButtonInteraction) {
    if (this.state !== "inProgress") {
      await interaction.deferUpdate();
      return;
    }
    const organiserRoleId = ConfigManager.getConfig().roles.organiserRole;
    const member = interaction.guild?.members.cache.get(interaction.user.id);
    const isOrganiser = member?.roles.cache.has(organiserRoleId);

    // Do not change any teams if Discord has rejected/expired the button.
    await interaction.deferUpdate();

    if (!isOrganiser || !this.finishedPicking) {
      return;
    }

    switch (interaction.customId) {
      case "draft-accept": {
        this.commitCompletedDraft(CurrentGameManager.getCurrentGame());
        await bestEffortPresentation("draft.accept.edit", async () => {
          const embed = this.createDraftEmbed(true, false);
          await this.finalizeMessage?.edit({
            embeds: embed.embeds,
            components: [],
          });
        });
        await bestEffortPresentation("draft.accept.announce", () =>
          interaction.channel?.isSendable()
            ? interaction.channel.send("Teams have been finalised!")
            : Promise.resolve()
        );
        break;
      }
      case "draft-cancel":
        this.state = "cancelled";
        this.clearTurnTimers();
        if (this.embedMessage) {
          await withObsoleteMessageGuard("delete", this.embedMessage, () =>
            this.embedMessage!.delete()
          );
        }
        if (interaction.channel?.isSendable())
          await bestEffortPresentation("draft.cancel.announce", () =>
            interaction.channel!.isSendable()
              ? interaction.channel!.send("Draft picking cancelled.")
              : Promise.resolve()
          );
        break;
    }
  }

  /** Validate the whole live roster before changing any authoritative assignment. */
  public completedDraftTeams(game: GameInstance, repair = false) {
    if (
      (!repair && this.state !== "inProgress") ||
      !this.finishedPicking ||
      this.getLateDraftablePlayers().length > 0
    )
      throw new Error("Draft is not complete.");
    const roster = game.getPlayers();
    const current = new Map(roster.map((p) => [p.discordSnowflake, p]));
    if (current.size !== roster.length)
      throw new Error("Duplicate live roster membership.");
    const seen = new Set<string>();
    const take = (players: PlayerInstance[]) =>
      players.map((player) => {
        const id = player.discordSnowflake;
        const live = current.get(id);
        if (!live || seen.has(id))
          throw new Error("Draft has a departed or duplicate player.");
        if (repair && live !== player)
          throw new Error("Draft contains a stale player reference.");
        seen.add(id);
        return live;
      });
    const teams = {
      RED: take(this.proposedTeams.RED),
      BLUE: take(this.proposedTeams.BLUE),
      UNDECIDED: take(this.proposedTeams.UNDECIDED),
    };
    for (const team of ["RED", "BLUE"] as const) {
      const captain = team === "RED" ? this.redCaptain : this.blueCaptain;
      const captains = teams[team].filter((p) => p.captain);
      if (
        !captain ||
        captains.length !== 1 ||
        captains[0].discordSnowflake !== captain.discordSnowflake ||
        game.getCaptainOfTeam(team)?.discordSnowflake !==
          captain.discordSnowflake
      )
        throw new Error(`Invalid ${team} draft captain.`);
    }
    if (teams.UNDECIDED.some((p) => !game.lateSignups?.has(p.discordSnowflake)))
      throw new Error("An original draft player remains unassigned.");
    for (const player of roster) {
      if (seen.has(player.discordSnowflake)) continue;
      if (
        !game.teams.UNDECIDED.includes(player) ||
        player.captain ||
        (repair && !game.lateSignups.has(player.discordSnowflake))
      )
        throw new Error("Draft omits an assigned or original player.");
      teams.UNDECIDED.push(player);
    }
    if (teams.UNDECIDED.some((p) => p.captain))
      throw new Error("Draft has an undecided captain.");
    return teams;
  }

  public commitCompletedDraft(game: GameInstance, repair = false): void {
    const teams = this.completedDraftTeams(game, repair);
    game.teams = teams;
    game.changeHowTeamsDecided(this.mode === "snake" ? "SNAKE_DRAFT" : "DRAFT");
    this.state = "finalized";
    this.clearTurnTimers();
  }

  public inspectRepairProgress() {
    return {
      ...this.exportRecoveryProgress(),
      firstPickTeam: this.firstPickTeam,
      pickCounts: { ...this.pickCounts },
      totalPicksMade: this.totalPicksMade,
      completedWithoutAdvance: this.completedWithoutAdvance,
      turnRevision: this.turnRevision,
      warningTimer: !!this.pickWarningTimeout,
      autoTimer: !!this.pickAutoTimeout,
      dmTimer: !!this.pickDmTimeout,
    };
  }

  /** Re-arm an ordinary draft without changing its picks, ordering or counters.
   * A requested turn must be derivable from intact draft progression. */
  public validateRepairTurn(game: GameInstance, requested?: Team): Team {
    const expected = this.getNextExpectedTurn();
    if (
      this.state !== "inProgress" ||
      this.finishedPicking ||
      !expected ||
      !this.getPickPool()?.pool.length ||
      !Channels.teamPicking?.isSendable()
    )
      throw new Error("Draft turn/pool/channel cannot be resumed safely.");
    if (requested ? requested !== expected : this.turn !== expected)
      throw new Error(
        "Requested or recorded turn does not match draft progression."
      );
    // A finished draft can reopen on its existing turn when two late
    // signups arrive. Its final pick was recorded but did not advance
    // the turn cursor. Only allow discrepancies recorded by this session.
    if (
      this.pickCounts.RED + this.pickCounts.BLUE !==
        this.totalPicksMade + this.completedWithoutAdvance ||
      (requested && (this.pendingVeto || this.latePickingStarted))
    )
      throw new Error(
        "Turn cannot be reconstructed from the recorded counters."
      );
    for (const team of ["RED", "BLUE"] as const) {
      const captain = team === "RED" ? this.redCaptain : this.blueCaptain;
      if (
        !captain ||
        game.getCaptainOfTeam(team)?.discordSnowflake !==
          captain.discordSnowflake ||
        !this.proposedTeams[team].some(
          (p) => p.discordSnowflake === captain.discordSnowflake
        )
      )
        throw new Error("Draft captain changed; cannot resume.");
    }
    const roster = new Map(
      game.getPlayers().map((p) => [p.discordSnowflake, p])
    );
    const proposed = [
      ...Object.values(this.proposedTeams).flat(),
      ...this.lateSignups,
    ];
    const ids = new Set(proposed.map((p) => p.discordSnowflake));
    if (
      ids.size !== proposed.length ||
      proposed.some((p) => roster.get(p.discordSnowflake) !== p)
    )
      throw new Error("Draft contains duplicate, departed or stale players.");
    if (
      [...roster.keys()].some((id) => !ids.has(id) && !game.lateSignups.has(id))
    )
      throw new Error("Draft omits an original registered player.");
    return expected;
  }

  public resumeTurn(game: GameInstance, requested?: Team): void {
    const expected = this.validateRepairTurn(game, requested);
    this.turn = expected;
    this.startTurnTimer();
  }

  public validateManualPick(game: GameInstance, targetId: string) {
    const team = this.validateRepairTurn(game);
    const pool = this.getPickPool();
    const player = pool?.pool.find((p) => p.discordSnowflake === targetId);
    if (
      !player ||
      !pool ||
      player.captain ||
      this.proposedTeams.RED.includes(player) ||
      this.proposedTeams.BLUE.includes(player)
    )
      throw new Error("Player is not eligible for the current draft turn.");
    return { team, player, pool: pool.type };
  }

  /** Caller owns the normal roster-operation queue. Uses the normal pick rules. */
  public async repairPick(
    game: GameInstance,
    targetId: string
  ): Promise<string | undefined> {
    const { team, player, pool } = this.validateManualPick(game, targetId);
    this.clearTurnTimers();
    try {
      await this.processPick(team, player, pool, "manual");
    } catch (error) {
      if (!this.proposedTeams[team].includes(player)) throw error;
      console.error("event=draft.repair_pick outcome=partial");
      return "Pick recorded, but subsequent draft progression failed. Inspect before continuing.";
    }
  }

  private getNextExpectedTurn(): Team | undefined {
    if (!this.firstPickTeam) return undefined;
    if (this.mode === "draft")
      return this.totalPicksMade % 2 === 0
        ? this.firstPickTeam
        : this.firstPickTeam === "RED"
          ? "BLUE"
          : "RED";
    return Math.floor((this.totalPicksMade + 1) / 2) % 2 === 0
      ? this.firstPickTeam
      : this.firstPickTeam === "RED"
        ? "BLUE"
        : "RED";
  }

  /** Synchronous invalidation; caller must ensure no operations are in flight. */
  public invalidateForRepair(): void {
    this.state = "cancelled";
    this.clearTurnTimers();
  }

  private getTurnCaptain() {
    switch (this.turn) {
      case "RED":
        return this.redCaptain!;
      case "BLUE":
        return this.blueCaptain!;
    }
  }

  private async sendTurnMessage() {
    const teamPickingChannel = Channels.teamPicking;

    if (!teamPickingChannel.isSendable()) {
      console.error(
        "Could not send message in team picking channel. Does the bot have perms?"
      );
      return;
    }

    const currentCaptain = this.getTurnCaptain();
    if (!currentCaptain) {
      console.error("No current captain!");
      return;
    }

    await CurrentGameManager.getCurrentGame().scenarios?.onDraftTurn(
      this.turn!
    );
    await bestEffortPresentation("draft.turn", async () => {
      const messages = await teamPickingChannel.messages.fetch({ limit: 10 });
      const lastTurnMessage = messages.find(
        (msg) =>
          !isEventDraftMessage(msg) &&
          msg.content.includes("It's your turn to choose!")
      );

      if (lastTurnMessage) {
        await lastTurnMessage.delete().catch(() => {});
      }

      await teamPickingChannel.send(
        `<@${currentCaptain.discordSnowflake}> It's your turn to choose! Please type an IGN or ping a player.` +
          (this.pendingVeto?.affected === this.turn
            ? ` 🚫 ${escapeIgn(this.proposedTeams.UNDECIDED.find((p) => p.discordSnowflake === this.pendingVeto?.target)?.ignUsed ?? "Player")} is vetoed this pick.`
            : "")
      );
    });
    this.startTurnTimer();
  }

  private getPickPool():
    | { type: "UNDECIDED"; pool: PlayerInstance[] }
    | { type: "LATE"; pool: PlayerInstance[] }
    | null {
    if (this.proposedTeams.UNDECIDED.length > 0) {
      return {
        type: "UNDECIDED",
        pool: this.proposedTeams.UNDECIDED.filter(
          (p) =>
            this.pendingVeto?.affected !== this.turn ||
            p.discordSnowflake !== this.pendingVeto?.target
        ),
      };
    }
    const lateDraftable = this.getLateDraftablePlayers();
    if (lateDraftable.length > 0) {
      return {
        type: "LATE",
        pool: lateDraftable,
      };
    }
    return null;
  }

  private async processPick(
    pickingTeam: Team,
    player: PlayerInstance,
    pickingFrom: "UNDECIDED" | "LATE",
    source: "manual" | "auto"
  ): Promise<void> {
    if (this.state !== "inProgress") return;
    const teamPickingChannel = Channels.teamPicking;
    this.proposedTeams[pickingTeam].push(player);
    if (pickingFrom === "LATE") {
      this.latePickingStarted = true;
      this.lateSignups = this.lateSignups.filter((p) => p !== player);
      if (this.lateDraftableBonus > 0) {
        this.lateDraftableBonus -= 1;
      } else if (this.lateDraftableWindow > 0) {
        this.lateDraftableWindow = Math.max(this.lateDraftableWindow - 1, 0);
      }
      this.syncLateDraftableWindow();
    } else {
      this.proposedTeams.UNDECIDED = this.proposedTeams.UNDECIDED.filter(
        (p) => p !== player
      );
    }

    if (this.pendingVeto?.affected === pickingTeam)
      this.pendingVeto = undefined;
    this.pickCounts[pickingTeam] += 1;
    player.draftSlotPlacement = this.pickCounts[pickingTeam];
    if (this.embedMessage) {
      await bestEffortPresentation("draft.pick.edit", () =>
        this.embedMessage!.edit(this.createDraftEmbed(false))
      );
    }
    if (this.state !== "inProgress") return;

    await bestEffortPresentation("draft.pick.announce", async () => {
      const safeName = escapeIgn(player.ignUsed ?? "Unknown Player");
      const displayName = await PrismaUtils.getDisplayNameWithTitle(
        player.playerId,
        `**${safeName}**`
      );
      if (this.state !== "inProgress") return;
      if (teamPickingChannel.isSendable()) {
        const teamEmoji = pickingTeam === "RED" ? "🔴" : "🔵";
        await teamPickingChannel.send(
          source === "manual"
            ? `${displayName} drafted to **${pickingTeam}** ${teamEmoji}`
            : `Time expired - Auto-picked ${displayName} for **${pickingTeam}** ${teamEmoji}`
        );
      }
    });

    if (
      pickingFrom === "UNDECIDED" &&
      this.proposedTeams.UNDECIDED.length === 1
    ) {
      const lastPlayer = this.proposedTeams.UNDECIDED[0];
      const otherTeam = pickingTeam === "RED" ? "BLUE" : "RED";
      this.proposedTeams[otherTeam].push(lastPlayer);
      this.proposedTeams.UNDECIDED = [];
      if (this.embedMessage) {
        await bestEffortPresentation("draft.last-pick.edit", () =>
          this.embedMessage!.edit(this.createDraftEmbed(false))
        );
      }
      if (this.state !== "inProgress") return;
      await bestEffortPresentation("draft.last-pick.announce", async () => {
        if (teamPickingChannel.isSendable()) {
          const safeLast = escapeIgn(lastPlayer.ignUsed ?? "Unknown Player");
          const displayLast = await PrismaUtils.getDisplayNameWithTitle(
            lastPlayer.playerId,
            safeLast
          );
          const otherEmoji = otherTeam === "RED" ? "🔴" : "🔵";
          await teamPickingChannel.send(
            `${displayLast} was automatically assigned to **${otherTeam}** ${otherEmoji}`
          );
        }
      });
    }

    if (
      this.proposedTeams.UNDECIDED.length === 0 &&
      this.getLateDraftablePlayers().length === 0
    ) {
      await this.handleRemainingLateSignups(teamPickingChannel);
      if (this.state !== "inProgress") return;
      this.finishedPicking = true;
      this.completedWithoutAdvance += 1;
      this.clearTurnTimers();
      await bestEffortPresentation("draft.finalization.prompt", () =>
        this.sendFinalizationMessage(teamPickingChannel)
      );
      return;
    }

    this.totalPicksMade += 1;
    this.turn = this.getNextTurn(pickingTeam);
    await this.sendTurnMessage();
  }

  private getNextTurn(pickingTeam: Team): Team {
    if (this.mode !== "snake" || !this.firstPickTeam) {
      return pickingTeam === "RED" ? "BLUE" : "RED";
    }
    const start = this.firstPickTeam;
    const other = start === "RED" ? "BLUE" : "RED";
    if (this.totalPicksMade === 1) {
      return other;
    }
    const block = Math.floor((this.totalPicksMade - 1) / 2);
    return block % 2 === 0 ? other : start;
  }

  private async sendFinalizationMessage(channel: TextChannel) {
    if (this.state !== "inProgress" || !channel.isSendable()) {
      return;
    }
    const embed = this.createDraftEmbed(true);
    this.finalizeMessage = await channel.send({
      content: "All players have been drafted! Here is the final draft.",
      ...embed,
    });
  }

  private clearTurnTimers() {
    this.turnRevision += 1;
    if (this.pickWarningTimeout) {
      clearTimeout(this.pickWarningTimeout);
      this.pickWarningTimeout = undefined;
    }
    if (this.pickAutoTimeout) {
      clearTimeout(this.pickAutoTimeout);
      this.pickAutoTimeout = undefined;
    }
    if (this.pickDmTimeout) {
      clearTimeout(this.pickDmTimeout);
      this.pickDmTimeout = undefined;
    }
  }

  public async cancelSession(): Promise<void> {
    const wasInProgress = this.state === "inProgress";
    this.state = "cancelled";
    this.clearTurnTimers();
    if (typeof this.embedMessage?.delete === "function") {
      await withObsoleteMessageGuard("delete", this.embedMessage, () =>
        this.embedMessage!.delete()
      );
    }
    // End-of-game cleanup also disposes finalized drafts; only an active
    // draft being cancelled should produce a channel announcement.
    if (wasInProgress) {
      const channel = Channels.teamPicking;
      if (channel.isSendable()) {
        await channel.send("Draft picking cancelled.");
      }
    }
  }

  private startTurnTimer() {
    this.clearTurnTimers();
    if (this.state !== "inProgress") return;
    const team = this.turn;
    const revision = this.turnRevision;
    const captain = this.getTurnCaptain();
    const teamPickingChannel = Channels.teamPicking;
    if (!team || !captain || !teamPickingChannel.isSendable()) return;

    const isFirstPick = this.pickCounts[team] === 0;
    const duration = isFirstPick ? 2 * 60 * 1000 : 60 * 1000;

    if (duration > 15_000) {
      const sendPickWarning = async () => {
        const done = GameRecoveryCoordinator.enterOperation();
        if (!done) {
          GameRecoveryCoordinator.deferUntilCaptureAborts(() => {
            void sendPickWarning();
          });
          return;
        }
        try {
          if (
            this.state !== "inProgress" ||
            this.turn !== team ||
            this.turnRevision !== revision ||
            !teamPickingChannel.isSendable()
          )
            return;
          await bestEffortPresentation("draft.timer.warning", () =>
            teamPickingChannel.send(
              `<@${captain.discordSnowflake}> has 15 seconds remaining before auto-pick for **${team}**.`
            )
          );
        } finally {
          done();
        }
      };
      this.pickWarningTimeout = setTimeout(sendPickWarning, duration - 15_000);
    }

    if (isFirstPick && duration > 60_000) {
      const sendPickReminder = async () => {
        const done = GameRecoveryCoordinator.enterOperation();
        if (!done) {
          GameRecoveryCoordinator.deferUntilCaptureAborts(() => {
            void sendPickReminder();
          });
          return;
        }
        try {
          if (
            this.state !== "inProgress" ||
            this.turn !== team ||
            this.turnRevision !== revision
          )
            return;
          try {
            const user = await teamPickingChannel.client.users.fetch(
              captain.discordSnowflake
            );
            await user.send(
              "⚠️ You have 1 minute remaining to make your opening pick. Please respond in the team picking channel."
            );
          } catch {
            // ignore DM failures
          }
        } finally {
          done();
        }
      };
      this.pickDmTimeout = setTimeout(sendPickReminder, duration - 60_000);
    }

    const autoPick = () => {
      const done = GameRecoveryCoordinator.enterOperation();
      if (!done) {
        GameRecoveryCoordinator.deferUntilCaptureAborts(autoPick);
        return;
      }
      const pick = async () => {
        if (this.turnRevision === revision) await this.executeAutoPick(team);
      };
      const command = TeamCommand.instance;
      void (command ? command.runRosterOperation(pick) : pick())
        .catch(() => console.error("event=draft.auto_pick outcome=failed"))
        .finally(done);
    };
    this.pickAutoTimeout = setTimeout(autoPick, duration);
  }

  private async executeAutoPick(expectedTeam: Team) {
    if (
      this.turn !== expectedTeam ||
      this.state !== "inProgress" ||
      this.finishedPicking
    ) {
      return;
    }
    this.clearTurnTimers();
    const poolInfo = this.getPickPool();
    const channel = Channels.teamPicking;
    if (!poolInfo || !poolInfo.pool.length) {
      if (channel.isSendable()) {
        await channel.send(
          "No eligible players remain to auto-pick. Organisers may need to adjust the draft manually."
        );
      }
      return;
    }

    const randomIndex = Math.floor(Math.random() * poolInfo.pool.length);
    const autoPlayer = poolInfo.pool[randomIndex];
    await this.processPick(expectedTeam, autoPlayer, poolInfo.type, "auto");
  }

  public async handleMessage(message: Message<boolean>) {
    if (this.state !== "inProgress" || this.finishedPicking) return;
    if (message.channel.id !== Channels.teamPicking.id) return;

    if (!message.channel.isSendable()) {
      console.error(
        "Can not send messages in the team picking channel! Does the bot have perms?"
      );
      return;
    }

    const user = message.author;
    if (user.bot) return;

    const currentCaptain = this.getTurnCaptain();
    if (!currentCaptain) return;

    if (currentCaptain.discordSnowflake !== user.id) {
      await message.delete().catch(() => {});
      return;
    }

    const currentTeam = this.turn;
    if (!currentTeam) return;

    const poolInfo = this.getPickPool();
    if (!poolInfo) {
      await message.channel.send(
        "No eligible players remain to draft. Organisers may need to adjust the draft manually."
      );
      await message.delete().catch(() => {});
      return;
    }

    const { type: pickingFrom, pool } = poolInfo;
    if (pickingFrom === "LATE") {
      this.latePickingStarted = true;
    }

    const firstMention = message.mentions.users.values().next().value;
    const ign = normalizeDraftIgn(message.content);
    let player = pool.find((p) =>
      firstMention
        ? p.discordSnowflake === firstMention.id
        : p.ignUsed?.toLowerCase() === ign
    );

    if (!player) {
      const result = resolveDraftPickFallback(ign, firstMention?.id, pool, {
        teams: this.proposedTeams,
        lateSignups: this.lateSignups,
        lateDraftable: this.getLateDraftablePlayers(),
        latePickingStarted: this.latePickingStarted,
        registered: CurrentGameManager.getCurrentGame().getPlayers(),
        vetoTarget:
          this.pendingVeto?.affected === currentTeam
            ? this.pendingVeto.target
            : undefined,
      });
      if ("feedback" in result) {
        await message.channel.send(result.feedback);
        await message.delete().catch(() => {});
        return;
      }
      player = result.player;
    }

    const existingTeam = Object.keys(this.proposedTeams).find((team) =>
      this.proposedTeams[team as Team].some(
        (p) => p.discordSnowflake === player.discordSnowflake
      )
    );

    if (existingTeam && existingTeam !== "UNDECIDED") {
      await message.channel.send(
        `Player ${escapeIgn(player.ignUsed ?? "Unknown Player")} is already picked on the other team!`
      );
      return;
    }

    if (
      this.redCaptain?.discordSnowflake === player.discordSnowflake ||
      this.blueCaptain?.discordSnowflake === player.discordSnowflake
    ) {
      await message.channel.send(
        `Player ${escapeIgn(player.ignUsed ?? "Unknown Player")} is the captain of the other team and cannot be picked.`
      );
      return;
    }

    this.clearTurnTimers();
    await this.processPick(currentTeam, player, pickingFrom, "manual");

    await withObsoleteMessageGuard("delete", message, () => message.delete());
    if (this.state !== "inProgress") return;
    const messages = await message.channel.messages.fetch({ limit: 10 });
    const invalidMessages = messages.filter(
      (msg) =>
        msg.author.bot &&
        !isEventDraftMessage(msg) &&
        msg.content.includes("Invalid player pick:")
    );

    await Promise.all(
      invalidMessages.map((msg) =>
        withObsoleteMessageGuard("delete", msg, () => msg.delete())
      )
    );
  }

  public async registerLateSignup(player: PlayerInstance) {
    if (
      this.state !== "inProgress" ||
      this.latePickingStarted ||
      this.lateSignups.some(
        (p) => p.discordSnowflake === player.discordSnowflake
      )
    )
      return;
    this.lateSignups.push(player);
    this.syncLateDraftableWindow();
    if (this.finishedPicking && this.getLateDraftablePlayers().length > 0) {
      // A newly available late pool reopens the existing turn. The old
      // finalisation button must not accept a now-incomplete draft.
      this.finishedPicking = false;
      const oldFinalization = this.finalizeMessage;
      this.finalizeMessage = undefined;
      this.startTurnTimer();
      if (oldFinalization)
        await bestEffortPresentation("draft.late.reopen", () =>
          oldFinalization.edit({ components: [] })
        );
    }
    if (this.embedMessage) {
      await withObsoleteMessageGuard("edit", this.embedMessage, () =>
        this.embedMessage!.edit(this.createDraftEmbed(false))
      );
    }
  }

  private syncLateDraftableWindow() {
    const evenLateCount =
      this.lateSignups.length - (this.lateSignups.length % 2);
    if (this.latePickingStarted) {
      this.lateDraftableWindow = Math.min(
        this.lateSignups.length,
        this.lateDraftableWindow
      );
      return;
    }
    this.lateDraftableWindow = evenLateCount;
  }

  private getLateDraftablePlayers(): PlayerInstance[] {
    const window = Math.min(
      this.lateSignups.length,
      this.lateDraftableWindow + this.lateDraftableBonus
    );
    if (window <= 0) {
      return [];
    }
    return this.lateSignups.slice(0, window);
  }

  private async handleRemainingLateSignups(channel: TextChannel) {
    if (this.lateSignups.length === 0) {
      return;
    }
    const leftovers = [...this.lateSignups];
    const uniqueLeftovers = leftovers.filter(
      (p, idx, arr) =>
        arr.findIndex((o) => o.discordSnowflake === p.discordSnowflake) ===
          idx &&
        !this.proposedTeams.UNDECIDED.some(
          (u) => u.discordSnowflake === p.discordSnowflake
        )
    );
    this.proposedTeams.UNDECIDED.push(...uniqueLeftovers);
    this.lateSignups = [];
    this.lateDraftableWindow = 0;
    this.lateDraftableBonus = 0;
    if (this.embedMessage) {
      await bestEffortPresentation("draft.late.edit", () =>
        this.embedMessage!.edit(this.createDraftEmbed(false))
      );
    }
    if (this.state !== "inProgress") return;
    await bestEffortPresentation("draft.late.announce", async () => {
      if (channel.isSendable()) {
        const names = uniqueLeftovers
          .map((p) => escapeIgn(p.ignUsed ?? "Unknown Player"))
          .join(", ");
        await channel.send(
          `Late signup${uniqueLeftovers.length > 1 ? "s" : ""} ${names} remain undecided and may not participate.`
        );
      }
    });
  }

  public async handleUnregister(discordSnowflake: string): Promise<void> {
    if (this.state !== "inProgress") return;
    let removedFromTeams = false;
    const teams: Array<Team | "UNDECIDED"> = ["RED", "BLUE", "UNDECIDED"];

    for (const team of teams) {
      const before = this.proposedTeams[team].length;
      this.proposedTeams[team] = this.proposedTeams[team].filter(
        (player) => player.discordSnowflake !== discordSnowflake
      );
      if (this.proposedTeams[team].length !== before) {
        removedFromTeams = true;
      }
    }

    this.lateSignups = this.lateSignups.filter(
      (player) => player.discordSnowflake !== discordSnowflake
    );

    if (removedFromTeams) {
      this.lateDraftableBonus += 1;
    }

    this.syncLateDraftableWindow();
    if (this.embedMessage) {
      await withObsoleteMessageGuard("edit", this.embedMessage, () =>
        this.embedMessage!.edit(this.createDraftEmbed(false))
      );
    }
  }
}
