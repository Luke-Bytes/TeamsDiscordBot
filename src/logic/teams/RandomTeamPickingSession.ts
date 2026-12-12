import {
  ChatInputCommandInteraction,
  ButtonInteraction,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Message,
  MessageFlags,
} from "discord.js";
import {
  TeamPickingSession,
  TeamPickingSessionState,
} from "./TeamPickingSession";
import { GameInstance } from "../../database/GameInstance";
import { PlayerInstance } from "../../database/PlayerInstance";
import { CurrentGameManager } from "../../logic/CurrentGameManager";
import { Team } from "@prisma/client";
import { EloUtil } from "../../util/EloUtil";
import { escapeIgn } from "../../util/Utils";
import { addPlayerListFields } from "../../util/PlayerListFields";
import {
  bestEffortPresentation,
  withObsoleteMessageGuard,
} from "../../util/DiscordFailures";

export class RandomTeamPickingSession extends TeamPickingSession {
  state: TeamPickingSessionState = "inProgress";
  embedMessage?: Message<boolean>;
  proposedTeams: Record<Team | "UNDECIDED", PlayerInstance[]> = {
    RED: [],
    BLUE: [],
    UNDECIDED: [],
  };
  redCaptain?: PlayerInstance;
  blueCaptain?: PlayerInstance;
  private mode: "random" | "elo" | "balance";
  private readonly previewCaptains = new Set<string>();

  constructor(mode: "random" | "elo" | "balance" = "random") {
    super();
    this.mode = mode;
  }

  public async initialize(interaction: ChatInputCommandInteraction) {
    const game = CurrentGameManager.getCurrentGame();

    //     this.proposedTeams = { ...game.teams };
    //     this.redCaptain = game.getCaptainOfTeam("RED");
    //     this.blueCaptain = game.getCaptainOfTeam("BLUE");

    //     if (!this.redCaptain && !this.blueCaptain) {
    //       await interaction.editReply({
    //         content:
    //           "The teams do not have captains. Please use `/captain set` to set the captains of the teams.",
    //       });
    //       this.state = "cancelled";
    //       return;
    //     } else if (!this.redCaptain) {
    //       await interaction.editReply({
    //         content:
    //           "Red team does not have a captain. Please use `/captain set` to set the captains of Red team.",
    //       });
    //       this.state = "cancelled";
    //       return;
    //     } else if (!this.blueCaptain) {
    //       await interaction.editReply({
    //         content:
    //           "Blue team does not have a captain. Please use `/captain set` to set the captains of Blue team.",
    //       });
    //       this.state = "cancelled";
    //       return;
    //   }
    // Simulate synchronously, then restore the authoritative roster before
    // any Discord await. Preview messages are not commits.
    const originalTeams = {
      RED: [...game.teams.RED],
      BLUE: [...game.teams.BLUE],
      UNDECIDED: [...game.teams.UNDECIDED],
    };
    const captains = new Map(
      game.getPlayers().map((p) => [p.discordSnowflake, Boolean(p.captain)])
    );
    try {
      game.createTeams(this.mode);
      this.proposedTeams = {
        RED: [...game.teams.RED],
        BLUE: [...game.teams.BLUE],
        UNDECIDED: [...game.teams.UNDECIDED],
      };
      this.previewCaptains.clear();
      for (const p of game.getPlayers()) {
        if (p.captain) this.previewCaptains.add(p.discordSnowflake);
      }
    } finally {
      game.teams.RED = originalTeams.RED;
      game.teams.BLUE = originalTeams.BLUE;
      game.teams.UNDECIDED = originalTeams.UNDECIDED;
      for (const p of game.getPlayers()) {
        p.captain = captains.get(p.discordSnowflake) ?? false;
      }
    }
    const embed = this.createTeamGenerateEmbed(game, this.proposedTeams);

    if (!interaction.deferred && !interaction.replied) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }

    this.embedMessage = await interaction.editReply(embed);
  }

  private shuffle() {
    const shuffled = Object.values(this.proposedTeams)
      .flat(1)
      .filter((p) => !p.captain)
      .sort(() => Math.random() - 0.5);
    const half = Math.ceil(shuffled.length / 2);

    const blue = shuffled.slice(0, half);
    const red = shuffled.slice(half);

    this.proposedTeams.BLUE = [this.blueCaptain!];
    this.proposedTeams.RED = [this.redCaptain!];

    this.proposedTeams.BLUE.push(...blue);
    this.proposedTeams.RED.push(...red);

    this.proposedTeams.UNDECIDED = [];
  }

  public async handleInteraction(interaction: ButtonInteraction) {
    if (this.state !== "inProgress") return;
    const game = CurrentGameManager.getCurrentGame();

    switch (interaction.customId) {
      //       case "random-team-accept":
      //         {
      //           const { embeds } = this.createTeamGenerateEmbed(game);
      //           await this.embedMessage?.edit({ embeds, components: [] });
      //           await interaction.update({});
      //           game.teams = this.proposedTeams;
      //           this.state = "finalized";
      //         }
      //         break;
      //       case "random-team-generate-reroll":
      //         {
      //           this.shuffle();
      //           const embed = this.createTeamGenerateEmbed(game);

      //           await this.embedMessage!.edit(embed);

      //           await interaction.update({});
      //         }
      case "random-team-accept": {
        const currentPlayers = game.getPlayers();
        if (currentPlayers.length < 2) {
          await interaction.reply({
            content:
              "Too few players remain to finalize these teams. Cancel and generate again.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const currentIds = new Set(
          currentPlayers.map((p) => p.discordSnowflake)
        );
        const assigned = new Set<string>();
        const takeCurrent = (players: PlayerInstance[]) =>
          players.filter((p) => {
            if (
              !currentIds.has(p.discordSnowflake) ||
              assigned.has(p.discordSnowflake)
            )
              return false;
            assigned.add(p.discordSnowflake);
            return true;
          });
        const nextTeams = {
          RED: takeCurrent(this.proposedTeams.RED),
          BLUE: takeCurrent(this.proposedTeams.BLUE),
          UNDECIDED: takeCurrent(this.proposedTeams.UNDECIDED),
        };
        nextTeams.UNDECIDED.push(
          ...currentPlayers.filter((p) => !assigned.has(p.discordSnowflake))
        );

        if (!nextTeams.RED.length || !nextTeams.BLUE.length) {
          await interaction.reply({
            content: "Both teams need players. Cancel and generate again.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const { embeds } = this.createTeamGenerateEmbed(game, nextTeams);
        // A failed acknowledgement must not commit teams. Presentation after
        // acknowledgement is not authoritative.
        await interaction.update({});
        game.teams.RED = nextTeams.RED;
        game.teams.BLUE = nextTeams.BLUE;
        game.teams.UNDECIDED = nextTeams.UNDECIDED;
        if (this.mode !== "random") {
          game.getPlayers().forEach((p) => {
            p.captain = this.previewCaptains.has(p.discordSnowflake);
          });
        }
        game.changeHowTeamsDecided(
          this.mode === "random"
            ? "RANDOMISED"
            : this.mode === "elo"
              ? "ELO"
              : "BALANCE"
        );
        this.state = "finalized";
        if (this.embedMessage) {
          await bestEffortPresentation("random.accept.edit", () =>
            this.embedMessage!.edit({ embeds, components: [] })
          );
        }
        break;
      }

      case "random-team-generate-reroll": {
        if (this.mode !== "random") {
          await interaction.update({});
          return;
        }
        const simulatedTeams = game.simulateShuffledTeams();
        const { embeds, components } = this.createTeamGenerateEmbed(
          game,
          simulatedTeams
        );
        // Keep the last visible proposal if acknowledgement or editing fails.
        await interaction.update({});
        if (this.embedMessage) {
          await withObsoleteMessageGuard(
            "edit",
            this.embedMessage,
            async () => {
              const message = await this.embedMessage!.edit({
                embeds,
                components,
              });
              this.proposedTeams = {
                RED: [...simulatedTeams.RED],
                BLUE: [...simulatedTeams.BLUE],
                UNDECIDED: [],
              };
              return message;
            }
          );
        }
        break;
      }

      case "random-team-generate-cancel":
        await interaction.update({ components: [] });
        await this.cancelSession();
        break;
    }
  }

  //   createTeamGenerateEmbed(game: GameInstance) {
  //     const redPlayers: PlayerInstance[] = this.proposedTeams.RED;
  //     const bluePlayers: PlayerInstance[] = this.proposedTeams.BLUE;

  //     const getString = (players: PlayerInstance[]) => {
  //       const captain = players.filter((p) => p.captain)[0];
  //       return players.length > 0
  //         ? `**${captain.ignUsed ?? "Unknown Player"}**\n` +
  //             players
  //               .filter((p) => !p.captain)
  //               .map((player) => player.ignUsed ?? "Unknown Player")
  //               .join("\n")
  //         : "No players";
  //     };

  createTeamGenerateEmbed(
    game: GameInstance,
    simulatedTeams?: Record<Team, PlayerInstance[]>
  ) {
    const teams = simulatedTeams || game.teams;

    const isCaptain = (player: PlayerInstance) =>
      this.mode !== "random" && simulatedTeams
        ? this.previewCaptains.has(player.discordSnowflake)
        : player.captain;
    const formatTeamString = (players: PlayerInstance[]) => {
      const ordered = [
        ...players.filter(isCaptain),
        ...players.filter((player) => !isCaptain(player)),
      ];
      return ordered.map((player) => {
        const playerString = `${EloUtil.getEloEmoji(player.elo)} ${escapeIgn(
          player.ignUsed ?? "Unknown Player"
        )}`;
        return isCaptain(player) ? `**${playerString}**` : playerString;
      });
    };

    const bluePlayersString = formatTeamString(teams.BLUE);
    const redPlayersString = formatTeamString(teams.RED);

    const embed = new EmbedBuilder()
      .setColor("#0099ff")
      .setTitle(
        this.mode === "elo"
          ? "Elo Teams"
          : this.mode === "balance"
            ? "Balanced Teams"
            : "Randomised Teams"
      )
      .setFooter({ text: "This is a preview. Confirm to lock teams." });
    addPlayerListFields(embed, [
      { name: "🔵 Blue Team 🔵", entries: bluePlayersString, inline: true },
      { name: "🔴 Red Team 🔴", entries: redPlayersString, inline: true },
    ]);

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("random-team-accept")
        .setLabel("Confirm Teams")
        .setStyle(ButtonStyle.Success)
    );

    if (this.mode === "random") {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId("random-team-generate-reroll")
          .setLabel("Reroll")
          .setStyle(ButtonStyle.Primary)
      );
    }

    row.addComponents(
      new ButtonBuilder()
        .setCustomId("random-team-generate-cancel")
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Danger)
    );

    return { embeds: [embed], components: [row] };
  }

  public async handleMessage(_message: Message<boolean>) {}

  public getState() {
    return this.state;
  }

  public async handleUnregister(discordSnowflake: string): Promise<void> {
    for (const team of ["RED", "BLUE", "UNDECIDED"] as const) {
      this.proposedTeams[team] = this.proposedTeams[team].filter(
        (p) => p.discordSnowflake !== discordSnowflake
      );
    }
    if (this.redCaptain?.discordSnowflake === discordSnowflake)
      this.redCaptain = undefined;
    if (this.blueCaptain?.discordSnowflake === discordSnowflake)
      this.blueCaptain = undefined;
    if (this.state === "inProgress" && this.embedMessage) {
      await withObsoleteMessageGuard("edit", this.embedMessage, () =>
        this.embedMessage!.edit(
          this.createTeamGenerateEmbed(
            GameInstance.getInstance(),
            this.proposedTeams
          )
        )
      );
    }
  }

  public async cancelSession(): Promise<void> {
    this.state = "cancelled";
    // A preview made no live-game changes. Cancellation must not restore a
    // stale snapshot over registrations/departures that occurred meanwhile.
    if (typeof this.embedMessage?.delete === "function") {
      await withObsoleteMessageGuard("delete", this.embedMessage, () =>
        this.embedMessage!.delete()
      );
    }
  }
}
