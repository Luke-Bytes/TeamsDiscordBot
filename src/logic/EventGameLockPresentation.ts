import { EmbedBuilder, type APIEmbedField } from "discord.js";
import type {
  EventGame,
  EventGameAvailability,
  EventGamePlayerSnapshot,
} from "@prisma/client";
import {
  presentationColour,
  presentationText,
  summaryEmbeds,
} from "../util/DiscordPresentation";
import { formatTimestamp } from "../util/Utils";
import { invitedGameTeams, readiness } from "./EventGameRules";
import { effectiveRoster, rosterLocked } from "./EventGameRosterState";
import { eventIdentityReconciliationNote } from "./EventGameIdentityReconciliation";

type RoomUpdate = { message: string; incomplete: boolean };

const colours = {
  RED: "🟥 Red",
  BLUE: "🟦 Blue",
  GREEN: "🟩 Green",
  YELLOW: "🟨 Yellow",
};

function nameList(players: EventGamePlayerSnapshot[]) {
  return players.map((p) =>
    /^[a-zA-Z0-9_]{1,16}$/.test(p.minecraftUsername)
      ? presentationText(p.minecraftUsername)
      : "Invalid saved username"
  );
}

function listFields(
  heading: string,
  label: string,
  players: EventGamePlayerSnapshot[]
): APIEmbedField[] {
  const entries = nameList(players);
  const fields: APIEmbedField[] = [];
  // Keep complete entries, including large rosters, without splitting names.
  for (let i = 0; i < Math.max(entries.length, 1); i += 25) {
    fields.push({
      name: i ? heading + " (continued)" : heading,
      value:
        "**" + label + "**\n" + (entries.slice(i, i + 25).join(", ") || "None"),
    });
  }
  return fields;
}

export function eventGameLockEmbeds(
  game: EventGame,
  action: "lock" | "close",
  announcementFailures = 0,
  rooms?: RoomUpdate
): EmbedBuilder[] {
  const locked = rosterLocked(game);
  const pending = game.availabilityStatus === "CLOSING";
  const invited = invitedGameTeams(game);
  const expected = locked ? effectiveRoster(game) : [];
  const rows = game.availability.map((r) => ({
    ...r,
    available: locked
      ? expected.filter((p) => p.teamId === r.teamId)
      : r.available,
  }));
  const verified = invited.filter((team) =>
    rows.some((row) => row.teamId === team.teamId && row.verified)
  );
  const incomplete = verified.length !== invited.length || !invited.length;
  const totals = readiness(game, rows);
  const title = pending
    ? "Registration finalisation pending"
    : locked
      ? "Rosters locked"
      : "Registration closed";
  const warning =
    pending || incomplete || announcementFailures > 0 || rooms?.incomplete;
  const next = pending
    ? `Retry /event-game ${action} game:${game.number} or explicitly accept unknown results.`
    : locked
      ? `Use /event-game registered game:${game.number} for copyable rosters and current substitutes.`
      : `Use /event-game registered game:${game.number} for the saved roster.`;
  const description = [
    `**${game.type === "PRACTICE" ? "Practice" : "Official"} game #${game.number}${game.title ? " — " + presentationText(game.title) : ""}**`,
    pending
      ? "Some registrations could not be verified. Finalisation is not complete."
      : incomplete
        ? "Saved with incomplete registration evidence."
        : locked && game.status === "SCHEDULED"
          ? "Registration closed. Substitutes are open for verified teams."
          : "Registration snapshot saved.",
    locked && incomplete && game.status === "SCHEDULED"
      ? "Substitutes are open for verified teams only."
      : "",
    locked
      ? "Other eligible players are from the saved registration snapshot, not confirmed substitutes."
      : "",
    locked && game.status === "SCHEDULED"
      ? eventIdentityReconciliationNote(game)
      : "",
    locked && game.status === "SCHEDULED" && !game.sides.length
      ? `Choose playing sides with /event-game sides game:${game.number}.`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const make = () =>
    new EmbedBuilder()
      .setTitle(title)
      .setColor(
        warning ? presentationColour.warning : presentationColour.success
      )
      .setDescription(description)
      .setFooter({ text: next });
  const pages = [make()];
  let page = pages[0];
  const add = (field: APIEmbedField) => {
    if (
      (page.data.fields?.length ?? 0) >= 25 ||
      page.length + field.name.length + field.value.length > 5800
    ) {
      page = make();
      pages.push(page);
    }
    page.addFields(field);
  };
  add({
    name: "🕒 Time",
    value: formatTimestamp(game.scheduledAt),
    inline: true,
  });
  add({
    name: "🗺️ Map",
    value: presentationText(game.map) || "Unknown",
    inline: true,
  });
  add({
    name: locked ? "Locked players" : "Registered players",
    value:
      (incomplete || totals.unknown ? "At least " : "") +
      totals.available +
      " / " +
      (invited.every((team) => rows.some((row) => row.teamId === team.teamId))
        ? totals.eligible + " eligible"
        : "unknown eligible"),
    inline: true,
  });
  add({
    name: "Teams verified",
    value: verified.length + " / " + invited.length,
    inline: true,
  });

  const selected = new Set(
    game.sides.flatMap((side) => side.teams.map((t) => t.teamId))
  );
  const groups = [
    ...game.sides,
    ...invited
      .filter((t) => !selected.has(t.teamId))
      .map((t) => ({ id: "", label: "", colour: null, teams: [t] })),
  ];
  for (const group of groups) {
    const groupRows = group.teams
      .map((team) => rows.find((row) => row.teamId === team.teamId))
      .filter((row): row is EventGameAvailability => !!row);
    const summary = readiness(
      group.id ? game : { ...game, sidePlayersNeeded: null },
      groupRows
    );
    const unknown = summary.unknown || groupRows.length !== group.teams.length;
    if (group.id)
      add({
        name: group.colour
          ? colours[group.colour]
          : presentationText(group.label),
        value:
          (unknown ? "At least " : "") +
          summary.available +
          " / " +
          (groupRows.length === group.teams.length
            ? summary.eligible + " eligible"
            : "unknown eligible") +
          (summary.readiness
            ? " · " +
              (unknown && summary.readiness === "READY"
                ? "Readiness unverified"
                : summary.readiness.toLowerCase())
            : ""),
      });
    for (const team of group.teams) {
      const row = groupRows.find((r) => r.teamId === team.teamId);
      const name =
        presentationText(team.name).slice(0, 150) +
        (!group.id && game.sides.length ? " (not selected)" : "");
      const heading =
        name +
        " — " +
        (row?.verified ? row.available.length : "Unknown") +
        " / " +
        (row?.eligible.length ?? "unknown") +
        (!group.id && summary.readiness
          ? " · " + summary.readiness.toLowerCase()
          : "");
      if (!row) {
        add({ name: heading, value: "Registration evidence unavailable." });
        continue;
      }
      const available = new Set(row.available.map((p) => p.signupId));
      const other = row.eligible.filter((p) => !available.has(p.signupId));
      const first = row.verified
        ? listFields(
            heading,
            locked ? "Locked players" : "Registered players",
            row.available
          )
        : [{ name: heading, value: "**Registration**\nUnable to verify" }];
      const rest = listFields(
        heading + " · eligibility",
        row.verified
          ? pending
            ? "Other eligible in snapshot"
            : "Other eligible at close"
          : "Eligible players",
        row.verified ? other : row.eligible
      );
      // Normally one field per team; split only if the combined lists exceed limits.
      if (
        first.length === 1 &&
        rest.length === 1 &&
        first[0].value.length + rest[0].value.length + 2 <= 1024
      )
        add({ name: heading, value: first[0].value + "\n\n" + rest[0].value });
      else for (const field of [...first, ...rest]) add(field);
    }
  }
  if (announcementFailures)
    add({
      name: "⚠️ Announcement updates",
      value: `Game saved, but ${announcementFailures} announcement(s) could not be refreshed. Retry /event-game recover game:${game.number}.`,
    });
  if (rooms?.message) {
    for (const embed of summaryEmbeds(
      "Side rooms",
      rooms.message +
        (rooms.incomplete
          ? `\n\nRetry /event-game rooms game:${game.number}.`
          : ""),
      rooms.incomplete ? "warning" : "information"
    )) {
      const value = embed.data.description!;
      if (value.length <= 1024)
        add({
          name: rooms.incomplete
            ? "⚠️ Side rooms need attention"
            : "Side rooms",
          value,
        });
      else pages.push(embed);
    }
  }
  if (pages.length > 1)
    pages.forEach((embed, index) =>
      embed.setFooter({ text: `${next} · Page ${index + 1}/${pages.length}` })
    );
  return pages;
}
