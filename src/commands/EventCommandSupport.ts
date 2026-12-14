import type {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
} from "discord.js";
import { eventService } from "../logic/EventService";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { eventTeamAutocomplete } from "./EventTeamCommands";
import { eventGameSideAutocomplete, sideFields } from "./EventGameSideOptions";
import { eventGameRosterAutocomplete } from "./EventGameRosterOptions";
import { eventPages } from "./EventPresentation";
import { eventStatusLabel, summaryEmbeds } from "../util/DiscordPresentation";
import {
  announcementClassChoices,
  announcementMapChoices,
} from "../util/AnnouncementOptions";

export async function eventAutocomplete(
  i: AutocompleteInteraction
): Promise<void> {
  if (
    !i.guildId ||
    !PermissionsUtil.hasRole(
      i.guild?.members.cache.get(i.user.id),
      "organiserRole"
    )
  ) {
    await i.respond([]);
    return;
  }
  const focused = i.options.getFocused(true);
  const query = String(focused.value).toLowerCase();
  if (focused.name === "map" || focused.name === "banned_classes") {
    await i.respond(
      focused.name === "map"
        ? announcementMapChoices(query, false)
        : announcementClassChoices(query)
    );
    return;
  }
  if (i.commandName === "event-game") {
    const action = i.options.getSubcommand();
    if (
      ["game", "team", "players"].includes(focused.name) ||
      (action === "result" && focused.name === "winner") ||
      (action === "swap" && ["out", "in"].includes(focused.name)) ||
      (action === "add" && ["player", "player2"].includes(focused.name)) ||
      (action === "pick" && ["player", "side"].includes(focused.name))
    ) {
      await eventGameRosterAutocomplete(i, focused.name, String(focused.value));
      return;
    }
  }
  if (
    i.commandName === "event-game" &&
    i.options.getSubcommand() === "sides" &&
    sideFields.includes(focused.name)
  ) {
    await eventGameSideAutocomplete(i, focused.name, focused.value);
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
  await i.respond(
    events
      .filter((event) =>
        `${event.title} ${event.id}`.toLowerCase().includes(query)
      )
      .slice(0, 25)
      .map((event) => ({
        name: `${event.title} (${eventStatusLabel(event.state)})`.slice(0, 100),
        value: event.id,
      }))
  );
}

export async function respondToEventSummary(
  i: ChatInputCommandInteraction,
  title: string,
  description: string
): Promise<void> {
  const pages = summaryEmbeds(title, description);
  await i.editReply({ embeds: [pages[0]], allowedMentions: { parse: [] } });
  for (const embed of pages.slice(1))
    await i.followUp({ embeds: [embed], allowedMentions: { parse: [] } });
}

export async function respondToGameReport(
  i: ChatInputCommandInteraction,
  description: string
): Promise<void> {
  const action = i.options.getSubcommand();
  if (action === "registered" || action === "availability") {
    // Native message code blocks make names easy to copy. The report already
    // bounds each section; pack whole sections without cutting any fences.
    const pages: string[] = [];
    for (const section of description.split("\n\n")) {
      const last = pages.length - 1;
      if (last >= 0 && pages[last].length + 2 + section.length <= 2000)
        pages[last] += "\n\n" + section;
      else pages.push(section);
    }
    await i.editReply({ content: pages[0], allowedMentions: { parse: [] } });
    for (const content of pages.slice(1))
      await i.followUp({ content, allowedMentions: { parse: [] } });
    return;
  }
  const titles: Record<string, string> = {
    history: "Event game history",
    stats: "Event game statistics",
  };
  if (action === "history" && description === "No matching event games.") {
    await respondToEvent(i, description);
    return;
  }
  await respondToEventSummary(
    i,
    titles[action] ?? "Event game updated",
    description
  );
}

export async function respondToEvent(
  i: ChatInputCommandInteraction,
  text: string
): Promise<void> {
  const pages = eventPages(text);
  await i.editReply({ content: pages[0], allowedMentions: { parse: [] } });
  for (const content of pages.slice(1))
    await i.followUp({ content, allowedMentions: { parse: [] } });
}
