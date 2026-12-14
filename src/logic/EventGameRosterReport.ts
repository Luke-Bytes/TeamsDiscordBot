import type { EventGame } from "@prisma/client";
import { presentationText } from "../util/DiscordPresentation";
import { effectiveRoster } from "./EventGameRosterState";
import { invitedGameTeams } from "./EventGameRules";
import { registeredGameReport } from "./EventGameReports";
import type { rosterAvailability } from "./EventGameRosterState";

export function lockedRosterReport(
  game: EventGame,
  live?: ReturnType<typeof rosterAvailability>[]
) {
  const expected = effectiveRoster(game);
  const rows = game.availability.map((row) => ({
    ...row,
    available:
      live?.find((team) => team.teamId === row.teamId)?.expected ??
      expected.filter((p) => p.teamId === row.teamId),
  }));
  const roster = registeredGameReport(game, rows, true);
  if (!live) return roster;
  const sections = [roster];
  for (const team of invitedGameTeams(game)) {
    const row = live.find((r) => r.teamId === team.teamId);
    const title = presentationText(team.name.replace(/\s+/g, " "));
    if (!row?.verified)
      sections.push(`**${title} — Live availability unknown**`);
    if (!row) continue;
    for (const [label, players] of [
      ["Available substitutes", row.substitutes],
      ["Locked players without a current checkmark", row.withdrawn],
      ["Inconsistent locked players", row.inconsistent],
    ] as const) {
      if (!players.length) continue;
      const names = players
        .map((p) => p.minecraftUsername)
        .filter((name) => /^[a-zA-Z0-9_]{1,16}$/.test(name));
      for (let i = 0; i < names.length; i += 80)
        sections.push(
          `**${title} — ${label}**\n\`\`\`\n${names.slice(i, i + 80).join("\n")}\n\`\`\``
        );
      if (names.length !== players.length)
        sections.push(`**${title} — ${label}**\nSome saved names are invalid.`);
    }
  }
  return sections.join("\n\n");
}
