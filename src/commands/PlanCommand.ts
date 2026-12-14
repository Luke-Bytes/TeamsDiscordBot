import {
  ChatInputCommandInteraction,
  ButtonInteraction,
  GuildMember,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder,
  MessageFlags,
  StringSelectMenuInteraction,
  StringSelectMenuBuilder,
} from "discord.js";
import { Command } from "./CommandInterface";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { GameInstance } from "../database/GameInstance";
import { escapeText } from "../util/Utils";
import { Channels } from "../Channels";
import { discordErrorCode, fetchGuildMember } from "../util/DiscordFailures";
import { OwnedInteractionSessions } from "../util/OwnedInteractionSessions";
import { parseInteractionId } from "../util/InteractionRoutes";

type Side = "RED" | "BLUE";
type TeamPlan = {
  bunker: string;
  gold: string;
  farmer: string;
};
type PlanPreview = {
  team: Side;
  lifecycle: string;
  roster: string;
  plan: TeamPlan;
  embed: EmbedBuilder;
  messageId?: string;
  busy: boolean;
};

const namespace = "ux:fwplan:" as const;
export const PLAN_OPEN_ROUTE = namespace + "open:";
const PLAN_SELECT_ROUTE = namespace + "select:";
const roles = ["Bunker", "Gold miner", "Farmer"] as const;
type PlanSelection = {
  team: Side;
  lifecycle: string;
  roster: string;
  selected: string[];
  page: number;
  choices: string[];
};

export function planPreparationButton(token: string) {
  return new ButtonBuilder()
    .setCustomId(PLAN_OPEN_ROUTE + token)
    .setLabel("Prepare Plan")
    .setStyle(ButtonStyle.Primary);
}
const actions = ["confirm", "randomise", "reset"] as const;
const stale =
  "That plan preview is no longer available. Use /plan make in your team chat.";

const JOBS: { name: string; max: number }[] = [
  { name: "Scout", max: 2 },
  { name: "Defender", max: 3 },
  { name: "Attacker", max: 2 },
  { name: "Healer", max: 1 },
];

function teamContext(
  interaction:
    | ChatInputCommandInteraction
    | ButtonInteraction
    | StringSelectMenuInteraction
): Side | undefined {
  const guild = interaction.guild;
  if (!guild) return;
  if (
    PermissionsUtil.isChannel(interaction, "redTeamChat") &&
    Channels.redTeamChat?.guild?.id === guild.id
  )
    return "RED";
  if (
    PermissionsUtil.isChannel(interaction, "blueTeamChat") &&
    Channels.blueTeamChat?.guild?.id === guild.id
  )
    return "BLUE";
}

function canEdit(
  game: GameInstance,
  team: Side,
  member: GuildMember | undefined
): boolean {
  return (
    !!member &&
    !!game.announced &&
    !game.isFinished &&
    !game.isRestarting &&
    (PermissionsUtil.hasRole(member, "organiserRole") ||
      (PermissionsUtil.hasRole(member, "captainRole") &&
        game.getCaptainOfTeam(team)?.discordSnowflake === member.id))
  );
}

function rosterKey(game: GameInstance, team: Side): string {
  return JSON.stringify(
    game
      .getPlayersOfTeam(team)
      .map((p) => [p.discordSnowflake, p.ignUsed, p.captain])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  );
}

export default class PlanCommand implements Command {
  public data = new SlashCommandBuilder()
    .setName("plan")
    .setDescription("Manage team plans.")
    .addSubcommand((sub) =>
      sub
        .setName("make")
        .setDescription("Set a plan for your team.")
        .addStringOption((opt) =>
          opt.setName("bunker").setDescription("Bunker").setRequired(true)
        )
        .addStringOption((opt) =>
          opt.setName("gold").setDescription("Gold miner").setRequired(true)
        )
        .addStringOption((opt) =>
          opt.setName("farmer").setDescription("Farmer").setRequired(true)
        )
    );

  private readonly previews = new OwnedInteractionSessions<PlanPreview>();
  private readonly selections = new OwnedInteractionSessions<PlanSelection>();
  private readonly confirming = new Set<Side>();
  private readonly latest: Partial<Record<Side, string>> = {};

  public name = "plan";
  public description = "Automatically manage team plans.";
  readonly interactionNamespace = namespace;
  readonly selectMenuIds = [PLAN_SELECT_ROUTE];
  readonly buttonIds = [
    PLAN_OPEN_ROUTE,
    ...actions.map((action) => namespace + action + ":"),
    // Retain acknowledgement for legacy controls, but never adopt a new plan.
    "plan_confirm",
    "plan_randomise",
    "plan_reset",
  ];

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const game = GameInstance.getInstance();
    const team = teamContext(interaction);
    const guild = interaction.guild;
    if (!team || !guild) {
      await interaction.reply({
        content: "Use this command in your team chat.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!canEdit(game, team, interaction.member as GuildMember | undefined)) {
      await interaction.reply({
        content:
          "Only the current team captain or an organiser can prepare a plan for an active game.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await this.preparePreview(
      interaction,
      team,
      game.getLifecycleToken(),
      rosterKey(game, team),
      ["bunker", "gold", "farmer"].map((role) =>
        interaction.options.getString(role, true)
      )
    );
  }

  private async preparePreview(
    interaction: ChatInputCommandInteraction | StringSelectMenuInteraction,
    team: Side,
    lifecycle: string,
    roster: string,
    selected: string[]
  ) {
    const game = GameInstance.getInstance();
    const guild = interaction.guild!;
    const teamPlayers = game
      .getPlayersOfTeam(team)
      .flatMap((p) => (p.ignUsed ? [p.ignUsed] : []));
    const names = selected.map((name) => name.toLowerCase());
    if (new Set(names).size !== names.length) {
      await interaction.reply({
        content: "Choose a different player for each of the three roles.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const canonical = names.map((name) =>
      teamPlayers.find((player) => player.toLowerCase() === name)
    );
    const [bunker, gold, farmer] = canonical;
    if (!bunker || !gold || !farmer) {
      await interaction.reply({
        content: "Choose three registered players on your current team.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply();
    const member = await fetchGuildMember(guild, interaction.user.id).catch(
      () => null
    );
    if (
      !canEdit(game, team, member ?? undefined) ||
      this.confirming.has(team) ||
      teamContext(interaction) !== team ||
      lifecycle !== game.getLifecycleToken() ||
      roster !== rosterKey(game, team)
    ) {
      await interaction.editReply(
        "Your permission or the game roster changed. No plan was created."
      );
      return;
    }

    const plan = { bunker, gold, farmer };
    const preview: PlanPreview = {
      team,
      lifecycle,
      roster,
      plan,
      embed: this.planEmbed(team, plan, teamPlayers),
      busy: false,
    };
    const token = this.previews.create(
      {
        userId: interaction.user.id,
        guildId: guild.id,
        channelId: interaction.channelId,
      },
      preview
    );
    this.latest[team] = token;
    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(namespace + "confirm:" + token)
        .setLabel("Confirm")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(namespace + "randomise:" + token)
        .setLabel("Randomise")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(namespace + "reset:" + token)
        .setLabel("Reset")
        .setStyle(ButtonStyle.Danger)
    );
    const owner = {
      userId: interaction.user.id,
      guildId: guild.id,
      channelId: interaction.channelId,
    };
    try {
      const message = await interaction.editReply({
        embeds: [preview.embed],
        components: [buttons],
        allowedMentions: { parse: [] },
      });
      if (
        this.latest[team] === token &&
        lifecycle === game.getLifecycleToken() &&
        roster === rosterKey(game, team)
      ) {
        preview.messageId = message.id;
      } else {
        this.previews.consume(token, owner);
        if (this.latest[team] === token) delete this.latest[team];
        await interaction.editReply({
          content: "This plan preview was replaced or the game changed.",
          embeds: [],
          components: [],
        });
      }
    } catch (error) {
      this.previews.consume(token, owner);
      if (this.latest[team] === token) delete this.latest[team];
      throw error;
    }
  }

  async handleButtonPress(interaction: ButtonInteraction): Promise<void> {
    if (interaction.customId.startsWith(PLAN_OPEN_ROUTE)) {
      await this.openSelection(interaction);
      return;
    }
    const parsed = parseInteractionId(interaction.customId, namespace);
    const guild = interaction.guild;
    const team = teamContext(interaction);
    if (
      !parsed ||
      !guild ||
      !team ||
      !actions.some((a) => a === parsed.action)
    ) {
      await interaction.reply({
        content: stale,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const owner = {
      userId: interaction.user.id,
      guildId: guild.id,
      channelId: interaction.channelId,
    };
    const game = GameInstance.getInstance();
    const preview = this.previews.get(parsed.token, owner);
    const current = () =>
      !!preview &&
      this.previews.get(parsed.token, owner) === preview &&
      this.latest[team] === parsed.token &&
      preview.team === team &&
      preview.messageId === interaction.message.id &&
      !!preview.messageId &&
      preview.lifecycle === game.getLifecycleToken() &&
      preview.roster === rosterKey(game, team) &&
      teamContext(interaction) === team &&
      !!game.announced &&
      !game.isFinished &&
      !game.isRestarting;

    if (!preview || preview.busy || !current()) {
      await interaction.reply({
        content: stale,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    preview.busy = true;
    let confirming = false;
    try {
      await interaction.deferUpdate();
      const member = await fetchGuildMember(guild, owner.userId).catch(
        () => null
      );
      if (!current() || !canEdit(game, team, member ?? undefined)) {
        await interaction.followUp({
          content: stale,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (parsed.action === "randomise") {
        const players = game
          .getPlayersOfTeam(team)
          .flatMap((p) => (p.ignUsed ? [p.ignUsed] : []));
        const embed = this.planEmbed(team, preview.plan, players);
        await interaction.editReply({
          embeds: [embed],
          allowedMentions: { parse: [] },
        });
        preview.embed = embed;
        return;
      }

      if (!this.previews.consume(parsed.token, owner)) return;
      this.confirming.add(team);
      confirming = true;
      delete this.latest[team];
      if (parsed.action === "reset") {
        await interaction.editReply({
          content: "Plan reset. Use /plan make to prepare another.",
          embeds: [],
          components: [],
          allowedMentions: { parse: [] },
        });
      } else {
        await interaction.editReply({
          content: "Plan confirmed!",
          embeds: [preview.embed],
          components: [],
          allowedMentions: { parse: [] },
        });
      }
    } catch (error) {
      // The edit may have reached Discord. Do not confirm an uncertain preview.
      this.previews.consume(parsed.token, owner);
      if (this.latest[team] === parsed.token) delete this.latest[team];
      console.warn(
        `Plan preview response failed code=${discordErrorCode(error) ?? "other"}`
      );
      throw error;
    } finally {
      if (confirming) this.confirming.delete(team);
      preview.busy = false;
    }
  }

  private selectionView(
    interaction: ButtonInteraction | StringSelectMenuInteraction,
    selection: Omit<PlanSelection, "choices">
  ) {
    const game = GameInstance.getInstance();
    const available = game
      .getPlayersOfTeam(selection.team)
      .filter(
        (player) =>
          player.ignUsed &&
          !selection.selected.includes(player.discordSnowflake)
      );
    const pages = Math.ceil(available.length / 23);
    const page = Math.max(0, Math.min(selection.page, pages - 1));
    const options = available
      .slice(page * 23, (page + 1) * 23)
      .map((player) => ({
        label: player.ignUsed!,
        value: player.discordSnowflake,
      }));
    const choices = options.map((option) => option.value);
    if (page > 0) options.push({ label: "Previous page", value: "page:prev" });
    if (page + 1 < pages)
      options.push({ label: "Next page", value: "page:next" });
    const token = this.selections.create(
      {
        userId: interaction.user.id,
        guildId: interaction.guildId!,
        channelId: interaction.channelId,
      },
      { ...selection, page, choices }
    );
    return {
      content: `Choose the ${roles[selection.selected.length]} (${selection.selected.length + 1}/3, page ${page + 1}/${pages}).`,
      components: [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(PLAN_SELECT_ROUTE + token)
            .addOptions(options)
        ),
      ],
      allowedMentions: { parse: [] as [] },
    };
  }

  private async openSelection(interaction: ButtonInteraction) {
    const game = GameInstance.getInstance();
    const team = teamContext(interaction);
    const guild = interaction.guild;
    const lifecycle = game.getLifecycleToken();
    if (
      !team ||
      !guild ||
      interaction.customId !== PLAN_OPEN_ROUTE + lifecycle
    ) {
      await interaction.reply({
        content: stale,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const roster = rosterKey(game, team);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const member = await fetchGuildMember(guild, interaction.user.id).catch(
      () => null
    );
    if (
      !canEdit(game, team, member ?? undefined) ||
      lifecycle !== game.getLifecycleToken() ||
      roster !== rosterKey(game, team) ||
      game.getPlayersOfTeam(team).filter((player) => player.ignUsed).length < 3
    ) {
      await interaction.editReply(
        "A current captain or organiser and three eligible teammates are required."
      );
      return;
    }
    await interaction.editReply(
      this.selectionView(interaction, {
        team,
        lifecycle,
        roster,
        selected: [],
        page: 0,
      })
    );
  }

  async handleSelectMenu(interaction: StringSelectMenuInteraction) {
    const parsed = parseInteractionId(interaction.customId, namespace);
    const guild = interaction.guild;
    const team = teamContext(interaction);
    const game = GameInstance.getInstance();
    const selection =
      parsed?.action === "select" && guild
        ? this.selections.consume(parsed.token, {
            userId: interaction.user.id,
            guildId: guild.id,
            channelId: interaction.channelId,
          })
        : undefined;
    const value = interaction.values[0];
    if (
      !selection ||
      !guild ||
      !team ||
      selection.team !== team ||
      selection.lifecycle !== game.getLifecycleToken() ||
      selection.roster !== rosterKey(game, team) ||
      interaction.values.length !== 1 ||
      (!selection.choices.includes(value) &&
        value !== "page:next" &&
        value !== "page:prev")
    ) {
      await interaction.reply({
        content: stale,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const selected = value.startsWith("page:")
      ? selection.selected
      : [...selection.selected, value];
    if (selected.length === 3) {
      const names = selected.map(
        (id) =>
          game
            .getPlayersOfTeam(team)
            .find((player) => player.discordSnowflake === id)?.ignUsed
      );
      if (!names.every((name): name is string => !!name)) {
        await interaction.reply({
          content: stale,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await this.preparePreview(
        interaction,
        team,
        selection.lifecycle,
        selection.roster,
        names
      );
      return;
    }
    await interaction.deferUpdate();
    const member = await fetchGuildMember(guild, interaction.user.id).catch(
      () => null
    );
    if (
      !canEdit(game, team, member ?? undefined) ||
      selection.lifecycle !== game.getLifecycleToken() ||
      selection.roster !== rosterKey(game, team)
    ) {
      await interaction.editReply({ content: stale, components: [] });
      return;
    }
    await interaction.editReply(
      this.selectionView(interaction, {
        ...selection,
        selected,
        page:
          value === "page:next"
            ? selection.page + 1
            : value === "page:prev"
              ? selection.page - 1
              : 0,
      })
    );
  }

  private planEmbed(team: Side, plan: TeamPlan, players: string[]) {
    const selected = Object.values(plan).map((name) => name.toLowerCase());
    const assignments = this.assignJobs(
      players.filter((name) => !selected.includes(name.toLowerCase()))
    );
    return new EmbedBuilder()
      .setColor(team === "RED" ? "#e74c3c" : "#3498db")
      .setTitle(`${team === "RED" ? "Red" : "Blue"} Team Plan`)
      .setDescription("Roles")
      .addFields({
        name: "\u200B",
        value: [
          `**${escapeText(plan.bunker)}** - Bunker`,
          `**${escapeText(plan.gold)}** - Gold`,
          `**${escapeText(plan.farmer)}** - Farmer`,
          ...assignments,
        ].join("\n"),
      });
  }

  private assignJobs(players: string[]): string[] {
    const assignments: string[] = [];
    const jobCounts: Record<string, number> = {};

    players.forEach((player) => {
      const availableJobs = JOBS.filter(
        (job) => (jobCounts[job.name] || 0) < job.max
      );
      const job =
        availableJobs[Math.floor(Math.random() * availableJobs.length)];
      if (job) {
        jobCounts[job.name] = (jobCounts[job.name] || 0) + 1;
        assignments.push(`**${escapeText(player)}** - ${job.name}`);
      }
    });

    return assignments;
  }
}
