import {
  ChatInputCommandInteraction,
  MessageContextMenuCommandInteraction,
  UserContextMenuCommandInteraction,
  SlashCommandBuilder,
  ApplicationCommandOptionData,
  ContextMenuCommandBuilder,
  ButtonInteraction,
  StringSelectMenuInteraction,
  UserSelectMenuInteraction,
  SlashCommandSubcommandsOnlyBuilder,
  SlashCommandOptionsOnlyBuilder,
  ModalSubmitInteraction,
  AutocompleteInteraction,
} from "discord.js";

export interface Command {
  data:
    | SlashCommandBuilder
    | SlashCommandOptionsOnlyBuilder
    | SlashCommandSubcommandsOnlyBuilder
    | ContextMenuCommandBuilder;
  name: string;
  description: string;
  buttonIds: string[]; //list of button IDs that the Command wants to listen to for handleButtonPress
  selectMenuIds?: string[]; // list of select menu IDs for handleSelectMenu
  userSelectMenuIds?: string[];
  /** New controls use a dedicated ux namespace; recovery exemptions are explicit. */
  interactionNamespace?: `ux:${string}:`;
  /** Only explicitly registered new event-only routes may bypass normal-game recovery. */
  recoveryIndependentIds?: readonly string[];
  isOwnedNavigationControl?(interaction: ButtonInteraction): boolean;
  guildOnly?: boolean;
  options?: ApplicationCommandOptionData[];
  execute(
    interaction:
      | ChatInputCommandInteraction
      | MessageContextMenuCommandInteraction
      | UserContextMenuCommandInteraction
  ): Promise<void>; // Execute must handle all interaction types

  handleButtonPress?(interaction: ButtonInteraction): Promise<void>;
  handleSelectMenu?(interaction: StringSelectMenuInteraction): Promise<void>;
  handleUserSelectMenu?(interaction: UserSelectMenuInteraction): Promise<void>;
  modalIds?: string[];
  handleModalSubmit?(interaction: ModalSubmitInteraction): Promise<void>;
  handleAutocomplete?(interaction: AutocompleteInteraction): Promise<void>;
}
