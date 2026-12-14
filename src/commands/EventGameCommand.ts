import {
  SlashCommandBuilder,
  MessageFlags,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
  type ModalSubmitInteraction,
} from "discord.js";
import type { Command } from "./CommandInterface";
import { eventService } from "../logic/EventService";
import { eventRequestMessage } from "../logic/EventRequestError";
import { PermissionsUtil } from "../util/PermissionsUtil";
import {
  registerEventGameCommands,
  executeEventGame,
} from "./EventGameCommands";
import {
  eventAutocomplete,
  respondToEvent,
  respondToGameReport,
} from "./EventCommandSupport";

import { EventGameManagementPanel } from "./EventGameManagementPanel";
import {
  GAME_NAMESPACE,
  gameButtons,
  gameSelects,
  gameModals,
  gameRoutes,
} from "./EventGameManagementViews";

export default class EventGameCommand implements Command {
  name = "event-game";
  description = "Schedule and record standalone event matches";
  readonly interactionNamespace = GAME_NAMESPACE;
  private readonly management = new EventGameManagementPanel();
  buttonIds = gameRoutes(gameButtons);
  selectMenuIds = gameRoutes(gameSelects);
  modalIds = gameRoutes(gameModals);
  recoveryIndependentIds = [
    ...this.buttonIds,
    ...this.selectMenuIds,
    ...this.modalIds,
  ];

  isOwnedNavigationControl(i: ButtonInteraction): boolean {
    return this.management.isOwnedNavigation(i);
  }
  async handleButtonPress(i: ButtonInteraction): Promise<void> {
    await this.management.handle(i);
  }
  async handleSelectMenu(i: StringSelectMenuInteraction): Promise<void> {
    await this.management.handle(i);
  }
  async handleModalSubmit(i: ModalSubmitInteraction): Promise<void> {
    await this.management.handle(i);
  }
  data = new SlashCommandBuilder()
    .setName(this.name)
    .setDescription(this.description);

  constructor() {
    registerEventGameCommands(this.data);
  }

  async handleAutocomplete(i: AutocompleteInteraction): Promise<void> {
    await eventAutocomplete(i);
  }

  async execute(i: ChatInputCommandInteraction): Promise<void> {
    if (!(await PermissionsUtil.isUserAuthorised(i)) || !i.guildId) return;
    const manage = i.options.getSubcommand() === "manage";
    if (manage) await i.deferReply({ flags: MessageFlags.Ephemeral });
    else await i.deferReply();
    try {
      if (manage) {
        await this.management.open(i);
        return;
      }
      const event = await eventService.get(
        i.guildId,
        i.options.getString("event") ?? undefined
      );
      const result = await executeEventGame(i, event);
      if (result !== null) await respondToGameReport(i, result);
    } catch (error) {
      await respondToEvent(i, eventRequestMessage(error));
    }
  }
}
