import {
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  UserContextMenuCommandInteraction,
} from "discord.js";
import type { Command } from "./CommandInterface";

export class PlayerContextCommand implements Command {
  readonly buttonIds: string[] = [];
  readonly data: ContextMenuCommandBuilder;

  constructor(
    readonly name: string,
    readonly description: string,
    private readonly open: (
      interaction: UserContextMenuCommandInteraction,
      target: string
    ) => Promise<void>
  ) {
    this.data = new ContextMenuCommandBuilder()
      .setName(name)
      .setType(ApplicationCommandType.User);
  }

  async execute(interaction: UserContextMenuCommandInteraction): Promise<void> {
    await this.open(interaction, interaction.targetId);
  }
}
