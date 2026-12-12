import {
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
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

export default class EventGameCommand implements Command {
  name = "event-game";
  description = "Schedule and record standalone event matches";
  buttonIds: string[] = [];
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
    await i.deferReply();
    try {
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
