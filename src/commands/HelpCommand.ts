import {
  ActionRowBuilder,
  type APIApplicationCommandOption,
  ApplicationCommandType,
  ApplicationCommandOptionType,
  ChatInputCommandInteraction,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from "discord.js";
import { Command } from "./CommandInterface";
import { escapeText } from "../util/Utils";
import { ConfigManager } from "../ConfigManager";
import { HELP_TOPICS } from "./HelpTopics";
import { PermissionsUtil } from "../util/PermissionsUtil";
import {
  commandType,
  isBotDirectMessage,
  requiresGuild,
} from "./CommandContexts";

type HelpCategory = "user" | "organiser" | "dev";
type HelpInteraction =
  | ChatInputCommandInteraction
  | StringSelectMenuInteraction;
const MANUAL_OVERRIDES: Record<string, HelpCategory> = {
  performance: "dev",
  test: "dev",
  "debug-scenario": "dev",
  "fix-game": "organiser",
  ask: "user",
  nickname: "user",
  plan: "user",
  register: "user",
  unregister: "user",
  captainnominate: "user",
  team: "organiser",
  game: "organiser",
  "game-request": "user",
  "event-game": "organiser",
  season: "organiser",
  class: "user",
  forfeit: "user",
  need: "user",
  vc: "user",
  sign: "user",
  spectate: "user",
  website: "user",
  shotbow: "user",
  wiki: "user",
  profile: "user",
  profilecreate: "user",
  titles: "user",
  title: "organiser",
  modcheck: "organiser",
  punish: "organiser",
  verify: "organiser",
  restart: "organiser",
  cleanup: "organiser",
  "recover-game": "organiser",
  massregister: "organiser",
  username: "organiser",
  announce: "organiser",
  captain: "organiser",
  player: "organiser",
  winner: "organiser",
  "season-recap": "organiser",
  scripts: "organiser",
  tierlist: "organiser",
};

// Reviewed player command roots, ordered by common tasks. New roots are hidden until reviewed.
const USER_SECTIONS = [
  {
    name: "Getting started & information",
    commands: ["ask", "website", "wiki", "shotbow", "maps"],
  },
  {
    name: "Joining games & events",
    commands: [
      "register",
      "unregister",
      "registered",
      "sign",
      "spectate",
      "need",
    ],
  },
  {
    name: "Teams & gameplay",
    commands: [
      "captainnominate",
      "class",
      "team",
      "teamless",
      "plan",
      "missing",
      "mvp",
      "forfeit",
    ],
  },
  {
    name: "Profiles, stats & rankings",
    commands: [
      "profile",
      "profilecreate",
      "stats",
      "history",
      "leaderboards",
      "titles",
      "wrapped",
      "season",
    ],
  },
  {
    name: "Minecraft accounts & player records",
    commands: ["igns", "name", "nickname", "punished"],
  },
  {
    name: "Utilities",
    commands: ["game-request", "vc", "timestamp", "coinflip"],
  },
  {
    name: "Friendly Wars scenarios",
    commands: [
      "game scenario guide",
      "game scenario open",
      "game scenario report-class",
    ],
  },
];

// Mixed-access command families must be classified by executable path.
const USER_PATHS: ReadonlySet<string> = new Set([
  "team list",
  "season view",
  "season status",
  "game scenario guide",
  "game scenario open",
  "game scenario report-class",
]);
const MIXED_ROOTS = new Set(["team", "season", "game", "event", "event-game"]);

type HelpEntry = Pick<Command, "name" | "description"> & {
  requiredOptions?: string[];
};

function requiredOptions(
  options: readonly APIApplicationCommandOption[] = []
): string[] {
  return options
    .filter((option) => "required" in option && option.required)
    .map((option) => option.name);
}

function commandPaths(command: Command): HelpEntry[] {
  const data = command.data.toJSON?.();
  const paths: HelpEntry[] = [];
  if (data && "options" in data) {
    for (const option of data.options ?? []) {
      if (option.type === ApplicationCommandOptionType.Subcommand) {
        paths.push({
          name: `${command.name} ${option.name}`,
          description: option.description,
          requiredOptions: requiredOptions(option.options),
        });
      } else if (option.type === ApplicationCommandOptionType.SubcommandGroup) {
        for (const sub of option.options ?? []) {
          paths.push({
            name: `${command.name} ${option.name} ${sub.name}`,
            description: sub.description,
            requiredOptions: requiredOptions(sub.options),
          });
        }
      }
    }
  }
  return paths.length
    ? paths
    : [
        {
          name: command.name,
          description: command.description,
          requiredOptions: requiredOptions(
            data && "options" in data ? data.options : []
          ),
        },
      ];
}

function formatCommand(command: HelpEntry, emphasise = false): string {
  const name = `/${command.name}`;
  const description = command.description
    ? ` — ${escapeText(command.description)}`
    : "";
  return `${emphasise ? `**${name}**` : name}${description}`;
}

// Discord limits apply to all embeds in one message, so send each page
// separately. Preserve line boundaries for ordinary command descriptions.
function splitLines(lines: string[], limit: number): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const line of lines) {
    for (let offset = 0; offset < line.length; offset += limit) {
      const part = line.slice(offset, offset + limit);
      if (chunk && chunk.length + 1 + part.length > limit) {
        chunks.push(chunk);
        chunk = "";
      }
      chunk += (chunk ? "\n" : "") + part;
    }
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export default class HelpCommand implements Command {
  public name = "help";
  public description = "Show available commands";
  public buttonIds: string[] = [];
  readonly interactionNamespace = "ux:help:" as const;
  readonly selectMenuIds = ["ux:help:topic"];
  private readonly getCommands: () => Command[];

  public data = new SlashCommandBuilder()
    .setName(this.name)
    .setDescription(this.description)
    .addStringOption((opt) =>
      opt
        .setName("scope")
        .setDescription("Which commands to show")
        .setRequired(false)
        .addChoices(
          { name: "players", value: "user" },
          { name: "organisers", value: "organiser" },
          { name: "dev", value: "dev" }
        )
    );

  constructor(getCommands: () => Command[]) {
    this.getCommands = getCommands;
  }

  public async execute(
    interaction: ChatInputCommandInteraction
  ): Promise<void> {
    const scope = interaction.options.getString("scope") as HelpCategory | null;
    if (!scope) {
      await interaction.reply({
        ...this.journey(interaction, "start"),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!this.canShow(interaction, scope)) {
      await interaction.reply({
        content:
          "That command reference is not available to you here. Use /help for player guidance.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const filtered = this.entries(interaction, scope);

    const title =
      scope === "organiser"
        ? "Organiser Commands"
        : scope === "dev"
          ? "Dev Commands"
          : "User Commands";

    const pages = [new EmbedBuilder().setTitle(title)];
    let embed = pages[0];
    const addSection = (name: string, lines: string[]) => {
      for (const [index, value] of splitLines(lines, 1024).entries()) {
        const fieldName = index ? name + " (continued)" : name;
        // Leave room for titles and any footer.
        if (
          (embed.data.fields?.length ?? 0) >= 25 ||
          embed.length + fieldName.length + value.length > 5500
        ) {
          embed = new EmbedBuilder().setTitle(title);
          pages.push(embed);
        }
        embed.addFields({ name: fieldName, value });
      }
    };

    if (scope === "user") {
      const remaining = new Map(filtered.map((cmd) => [cmd.name, cmd]));
      for (const section of USER_SECTIONS) {
        const lines: string[] = [];
        for (const name of section.commands) {
          for (const [path, command] of remaining) {
            if (path !== name && !path.startsWith(`${name} `)) continue;
            lines.push(formatCommand(command, true));
            remaining.delete(path);
          }
        }
        if (lines.length) {
          addSection(section.name, lines);
        }
      }
      if (remaining.size) {
        addSection(
          "Other commands",
          [...remaining.values()]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((cmd) => formatCommand(cmd, true))
        );
      }
      if (!filtered.length) {
        embed.setDescription("No commands matched this category.");
      }
    } else {
      const descriptions = splitLines(
        filtered
          .map((cmd) => formatCommand(cmd))
          .sort((a, b) => a.localeCompare(b)),
        4096
      );
      embed.setDescription(
        descriptions[0] ?? "No commands matched this category."
      );
      for (const description of descriptions.slice(1)) {
        pages.push(
          new EmbedBuilder().setTitle(title).setDescription(description)
        );
      }
    }

    await interaction.reply({
      embeds: [pages[0]],
      allowedMentions: { parse: [] },
      flags: MessageFlags.Ephemeral,
    });
    for (const page of pages.slice(1)) {
      await interaction.followUp({
        embeds: [page],
        allowedMentions: { parse: [] },
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  private canShow(interaction: HelpInteraction, scope: HelpCategory): boolean {
    if (scope === "user") return true;
    return Boolean(
      interaction.guild &&
        !isBotDirectMessage(interaction) &&
        PermissionsUtil.hasRole(
          interaction.member as GuildMember,
          "organiserRole"
        ) &&
        (scope !== "dev" || ConfigManager.getConfig().dev.enabled)
    );
  }

  private entries(
    interaction: HelpInteraction,
    scope: HelpCategory
  ): HelpEntry[] {
    const directMessage = isBotDirectMessage(interaction);
    return this.getCommands()
      .filter(
        (cmd) =>
          cmd.name !== this.name &&
          commandType(cmd) === ApplicationCommandType.ChatInput &&
          (!directMessage || !requiresGuild(cmd))
      )
      .flatMap((command) => {
        if (MIXED_ROOTS.has(command.name)) {
          return commandPaths(command).filter(
            (entry) =>
              (USER_PATHS.has(entry.name) ? "user" : "organiser") === scope
          );
        }
        return this.inferCategory(command) === scope
          ? commandPaths(command)
          : [];
      });
  }

  private journey(interaction: HelpInteraction, topic: string) {
    const entries = this.entries(interaction, "user");
    const organiser = this.canShow(interaction, "organiser");
    const available = new Map(entries.map((entry) => [entry.name, entry]));
    if (organiser)
      for (const entry of this.entries(interaction, "organiser"))
        available.set(entry.name, entry);

    const topics = HELP_TOPICS.filter(
      (item) =>
        (!item.organiser || organiser) &&
        item.steps.some(([path]) => available.has(path))
    );
    const selected = topics.find((item) => item.id === topic) ?? topics[0];
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("Friendly Wars help");
    if (selected) {
      embed.setDescription(selected.label + "\n" + selected.intro);
      for (const [path, text] of selected.steps) {
        const entry = available.get(path);
        if (!entry) continue;
        const options = entry.requiredOptions;
        embed.addFields({
          name: "/" + path,
          value:
            text +
            (options?.length
              ? "\nRequired slash options: " +
                options.map((option) => `\`${option}\``).join(", ")
              : ""),
        });
      }
      if (
        selected.id === "profile" &&
        interaction.guild &&
        this.getCommands().some(
          (cmd) =>
            cmd.name === "View player profile" &&
            commandType(cmd) === ApplicationCommandType.User
        )
      )
        embed.addFields({
          name: "Discord user action",
          value:
            "Right-click or long-press a member, then Apps → View player profile.",
        });
      if (
        selected.id === "moderation" &&
        organiser &&
        this.getCommands().some(
          (cmd) =>
            cmd.name === "Review player" &&
            commandType(cmd) === ApplicationCommandType.User
        )
      )
        embed.addFields({
          name: "Private player review",
          value:
            "Right-click or long-press a member, then Apps → Review player.",
        });
    } else {
      embed.setDescription(
        "Use the slash-command picker to find available commands."
      );
    }
    embed.setFooter({
      text:
        "Command reference: /help scope:players" +
        (organiser ? " or scope:organisers" : ""),
    });
    const components = topics.length
      ? [
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(this.selectMenuIds[0])
              .setPlaceholder("Choose a task")
              .addOptions(
                topics.map((item) => ({
                  label: item.label,
                  value: item.id,
                  default: item.id === selected?.id,
                }))
              )
          ),
        ]
      : [];
    return {
      embeds: [embed],
      components,
      allowedMentions: { parse: [] as [] },
    };
  }

  async handleSelectMenu(
    interaction: StringSelectMenuInteraction
  ): Promise<void> {
    if (interaction.customId !== this.selectMenuIds[0]) return;
    await interaction.update(this.journey(interaction, interaction.values[0]));
  }

  private inferCategory(command: Command): HelpCategory | undefined {
    // Presentation classification only; never infer access from function source.
    if (Object.prototype.hasOwnProperty.call(MANUAL_OVERRIDES, command.name))
      return MANUAL_OVERRIDES[command.name];
    return USER_SECTIONS.some((section) =>
      section.commands.includes(command.name)
    )
      ? "user"
      : undefined;
  }
}
