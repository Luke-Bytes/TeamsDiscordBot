import type { EventGame } from "@prisma/client";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
  type InteractionEditReplyOptions,
} from "discord.js";
import { presentationText, summaryEmbeds } from "../util/DiscordPresentation";
import { formatTimestamp } from "../util/Utils";
import { gameHeadline } from "../logic/EventGameReports";
import { gameRooms } from "../logic/EventGameRoomState";
import {
  effectiveRoster,
  guestRoster,
  rosterLocked,
} from "../logic/EventGameRosterState";

import { GAME_NAMESPACE } from "../logic/EventGameAnnouncementControl";
export { GAME_NAMESPACE };
export const gameButtons = [
  "open",
  "prev",
  "next",
  "back",
  "refresh",
  "confirm",
  "save",
  "announce",
  "official",
  "practice",
  "form",
];
export const gameSelects = ["select"];
export const gameModals = ["submit"];
export const gameRoutes = (actions: string[]) =>
  actions.map((a) => GAME_NAMESPACE + a + ":");
export const noMentions = { parse: [] as never[] };
export const PAGE_SIZE = 25;
export type GameChoice = { label: string; value: string; description?: string };

export function gamePanelButton(
  action: string,
  token: string,
  label: string,
  style = ButtonStyle.Secondary
) {
  return new ButtonBuilder()
    .setCustomId(GAME_NAMESPACE + action + ":" + token)
    .setLabel(label)
    .setStyle(style);
}

export function pageChoices<T>(items: T[], requested: number) {
  const pageCount = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const page = Math.max(0, Math.min(requested, pageCount - 1));
  return {
    page,
    pageCount,
    items: items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
  };
}

export function choiceView(
  token: string,
  title: string,
  description: string,
  choices: GameChoice[],
  page: number,
  extra: ButtonBuilder[] = []
): InteractionEditReplyOptions {
  const p = pageChoices(choices, page);
  const rows: Array<
    ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>
  > = [];
  if (p.items.length)
    rows.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(GAME_NAMESPACE + "select:" + token)
          .setPlaceholder("Choose an option")
          .addOptions(
            p.items.map((c) => ({
              label: c.label.slice(0, 100) || "Unnamed",
              value: c.value,
              ...(c.description
                ? { description: c.description.slice(0, 100) }
                : {}),
            }))
          )
      )
    );
  rows.push(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      gamePanelButton("back", token, "Back"),
      gamePanelButton("prev", token, "Previous").setDisabled(p.page === 0),
      gamePanelButton("next", token, "Next").setDisabled(
        p.page + 1 >= p.pageCount
      ),
      ...extra
    )
  );
  return {
    content: null,
    attachments: [],
    allowedMentions: noMentions,
    components: rows,
    embeds: [
      new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(title.slice(0, 256))
        .setDescription(description.slice(0, 4096) || "No options available.")
        .setFooter({
          text: `Page ${p.page + 1} of ${p.pageCount} · Reopen with /event-game manage`,
        }),
    ],
  };
}

export function gameActions(
  game: EventGame,
  activeEvent: boolean
): GameChoice[] {
  const choices: GameChoice[] = [
    { label: "Registration & roster", value: "roster" },
    { label: "Match details", value: "details" },
  ];
  const add = (label: string, value: string) => choices.push({ label, value });
  if (!activeEvent) return choices;
  const scheduled = game.status === "SCHEDULED";
  const active = scheduled || game.status === "IN_PROGRESS";
  const locked = rosterLocked(game);
  const rooms = gameRooms(game);
  if (game.deliveries.some((d) => ["READY", "SENT"].includes(d.status)))
    add("Refresh saved announcements", "recover");
  if (
    active &&
    game.availabilityStatus === "OPEN" &&
    game.deliveries.some((d) => ["PENDING", "SENT"].includes(d.status))
  )
    add("Retry announcement delivery", "publish");
  if (scheduled) {
    if (!locked && game.availabilityStatus !== "CANCELLED")
      add("Lock roster", "lock");
    if (!rooms.length && !guestRoster(game).length)
      add("Configure sides", "sides");
    if (locked) {
      add("Add late players", "add");
      add("Swap starter for substitute", "swap");
      if (game.sides.length >= 2 && !rooms.length)
        add("Pick individual guests", "guest");
    }
    if (game.sides.length >= 2 && locked)
      add("Record actual start (now)", "start");
  }
  if (active && game.sides.length >= 2) {
    add("Prepare side rooms", "rooms");
    if (locked) {
      add("Check voice attendance", "attendance");
      add("Move players to sides", "move");
    }
  }
  if (rooms.some((r) => r.kind === "voice"))
    add("Return to team picking", "return");
  if (rooms.length) add("Clear temporary rooms", "clear");
  if (active || game.result)
    add(game.result ? "Correct match result" : "Record match result", "result");
  if (!scheduled && game.status !== "CANCELLED")
    add("Record actual participants", "participants");
  if (
    ["CANCELLED", "ABANDONED"].includes(game.status) ||
    game.result?.outcome === "VOID"
  ) {
    if (["OPEN", "CLOSING"].includes(game.availabilityStatus))
      add("Cancel outstanding availability", "cancel-availability");
  }
  add("Correct practice / official classification", "classify");
  return choices;
}

export function gameDashboard(
  token: string,
  game: EventGame,
  eventTitle: string,
  activeEvent: boolean
): InteractionEditReplyOptions {
  const roster = rosterLocked(game) ? effectiveRoster(game) : [];
  const registration = {
    OPEN: "Registration open",
    CLOSING: "Registration evidence incomplete — retry lock",
    CLOSED: rosterLocked(game) ? "Roster locked" : "Registration closed",
    CANCELLED: "Registration cancelled",
  }[game.availabilityStatus];
  const counts = game.sides.map(
    (side) =>
      `${side.colour ?? side.label}: ${rosterLocked(game) ? roster.filter((p) => p.sideId === side.id).length + " players" : side.teams.length + " team(s)"}`
  );
  const uncertain = game.deliveries.filter(
    (d) => d.status === "SENDING"
  ).length;
  const description = [
    gameHeadline(game),
    `**Time:** ${formatTimestamp(game.scheduledAt)} · **Map:** ${presentationText(game.map)}`,
    `**Registration:** ${registration}`,
    rosterLocked(game)
      ? `**Locked roster:** ${roster.length} · ${roster.filter((p) => !p.sideId).length} unassigned`
      : "",
    `**Playing sides:** ${counts.join(" · ") || "Not selected"}`,
    `**Announcements:** ${game.deliveries.filter((d) => d.status === "READY").length}/${game.deliveries.length} ready`,
    uncertain
      ? `${uncertain} uncertain sends need exact-message recovery via /event-game view.`
      : "",
    `**Temporary rooms:** ${gameRooms(game).length}`,
    game.status === "SCHEDULED" && gameRooms(game).length
      ? "Return players and clear temporary rooms before changing sides or individual guest assignments."
      : "",
    game.result
      ? "**Result recorded.** Open Match details for the outcome."
      : "",
    game.recordedTeamIds.length
      ? `Actual participation: ${game.recordedTeamIds.length} team list(s) saved.`
      : "Actual participation not recorded.",
    !activeEvent ? "This event is not active. History is read-only." : "",
    "Choose Registration & roster or Match details to see complete paginated lists.",
  ]
    .filter(Boolean)
    .join("\n");
  return choiceView(
    token,
    presentationText(eventTitle) + " — Match management",
    description,
    gameActions(game, activeEvent),
    0,
    [gamePanelButton("refresh", token, "Refresh")]
  );
}

/** Keep registered-player code fences intact while paging complete sections. */
export function gameReportEmbeds(
  title: string,
  report: string
): EmbedBuilder[] {
  if (!report.includes("\x60\x60\x60")) return summaryEmbeds(title, report);
  const pages: string[] = [];
  for (const section of report.split("\n\n")) {
    const last = pages.length - 1;
    if (last >= 0 && pages[last].length + section.length + 2 <= 3500)
      pages[last] += "\n\n" + section;
    else pages.push(section);
  }
  return pages.flatMap((page, index) =>
    summaryEmbeds(title, page).map((embed) =>
      embed.setFooter({
        text: `Page ${index + 1}/${pages.length} · /event-game manage`,
      })
    )
  );
}
