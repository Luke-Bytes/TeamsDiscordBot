import type { AutocompleteInteraction, ChatInputCommandInteraction } from "discord.js";
import { eventService } from "../logic/EventService";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { eventTeamAutocomplete } from "./EventTeamCommands";
import { eventPages } from "./EventPresentation";
import { announcementClassChoices, announcementMapChoices } from "../util/AnnouncementOptions";

export async function eventAutocomplete(i: AutocompleteInteraction): Promise<void> {
  if (!i.guildId || !PermissionsUtil.hasRole(i.guild?.members.cache.get(i.user.id), "organiserRole")) {
    await i.respond([]);
    return;
  }
  const focused = i.options.getFocused(true);
  const query = focused.value.toLowerCase();
  if (focused.name === "map" || focused.name === "banned_classes") {
    await i.respond(focused.name === "map" ? announcementMapChoices(query, false) : announcementClassChoices(query));
    return;
  }
  if (focused.name === "team" || focused.name === "participant") {
    await eventTeamAutocomplete(i, focused.name, query);
    return;
  }
  if (focused.name !== "event") {
    await i.respond([]);
    return;
  }
  const events = await eventService.list(i.guildId);
  await i.respond(events
    .filter((event) => `${event.title} ${event.id}`.toLowerCase().includes(query))
    .slice(0, 25)
    .map((event) => ({
      name: `${event.title} (${event.state})`.slice(0, 100),
      value: event.id,
    })));
}

export async function respondToEvent(i: ChatInputCommandInteraction, text: string): Promise<void> {
  const pages = eventPages(text);
  await i.editReply({ content: pages[0], allowedMentions: { parse: [] } });
  for (const content of pages.slice(1))
    await i.followUp({ content, allowedMentions: { parse: [] } });
}
