import { Team } from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import { escapeText } from "../util/Utils";

export function recentTeammateRequest(question: string) {
  const match =
    /^(?:was i|have i been|were we|did i play) (?:on the same team as|on the same team with|teamed with|with) (.{3,32}?) (?:for|in|during) (?:the )?(last|latest|most recent) (\d{1,2}) (?:fws|friendly wars|games|matches)\??$/i.exec(
      question.trim()
    );
  if (!match || !/^[a-z0-9_]+(?: [a-z0-9_]+)*$/i.test(match[1])) return null;
  return { name: match[1], count: Number(match[3]) };
}

export function asksForHostCounts(question: string): boolean {
  return /^(?:(?:give|show|list)(?: me)? (?:the )?number of times each host has hosted (?:an? )?(?:events?|games?|fws|friendly wars)|(?:how many|number of) (?:events?|games?|fws|friendly wars) (?:has each host hosted|(?:hosted )?(?:by|per) (?:each )?host)|(?:list|show)(?: me)? (?:the )?host counts)\??$/i.test(
    question.trim()
  );
}

/** Community-supplied clan expansion; exact official spelling is unverified. */
export function communityAcronymAnswer(question: string): string | null {
  const match =
    /^(?:what (?:does |means? (?:the acronym )?|is (?:the acronym )?)|meaning of )(?:the acronym )?apl(?: stand for| mean)?[?.!]?$/i.exec(
      question.trim()
    );
  return match
    ? "APL is an Annihilation clan whose name stands for Asesinos Pro Latinos, according to FW community usage. The exact original clan spelling isn't confirmed."
    : null;
}

export async function answerRecentTeammate(
  discordUserId: string,
  request: NonNullable<ReturnType<typeof recentTeammateRequest>>
): Promise<string> {
  if (request.count < 1 || request.count > 10)
    return "I can check between 1 and 10 recent finished FWs at a time.";
  const self = await prismaClient.player.findUnique({
    where: { discordSnowflake: discordUserId },
    select: { id: true },
  });
  if (!self) return "I couldn't find your linked FW player account.";
  // For spaced conversational names, try only bounded exact spelling variants.
  // Never silently pick between multiple matching registered players.
  const spellings = request.name.includes(" ")
    ? [request.name.replace(/ /g, ""), request.name.replace(/ /g, "_")].flatMap(
        (name) => [name, name + "_", "_" + name, "_" + name + "_"]
      )
    : [request.name];
  const matches = await prismaClient.player.findMany({
    where: {
      OR: [...new Set(spellings)]
        .filter((name) => /^[a-z0-9_]{3,16}$/i.test(name))
        .map((name) => ({ latestIGN: { equals: name, mode: "insensitive" } })),
    },
    select: { id: true, latestIGN: true },
    take: 2,
  });
  if (matches.length !== 1)
    return matches.length
      ? "More than one FW player matches that name. Please use their exact Minecraft IGN."
      : "I couldn't find that FW player. Please use their exact Minecraft IGN.";
  const other = matches[0];
  if (other.id === self.id) return "Please name a different FW player.";
  const games = await prismaClient.game.findMany({
    where: { finished: true, winner: { in: [Team.RED, Team.BLUE] } },
    orderBy: [{ endTime: "desc" }, { id: "asc" }],
    take: request.count,
    select: { id: true, endTime: true },
  });
  if (!games.length) return "I found no finished FWs to check.";
  const rows = await prismaClient.gameParticipation.findMany({
    where: {
      gameId: { in: games.map((game) => game.id) },
      playerId: { in: [self.id, other.id] },
      team: { in: [Team.RED, Team.BLUE] },
    },
    select: { gameId: true, playerId: true, team: true },
  });
  let together = 0;
  const details = games.map((game) => {
    const own = rows.find(
      (row) => row.gameId === game.id && row.playerId === self.id
    );
    const teammate = rows.find(
      (row) => row.gameId === game.id && row.playerId === other.id
    );
    const same = own && teammate && own.team === teammate.team;
    if (same) together++;
    const result =
      !own || !teammate
        ? !own && !teammate
          ? "neither recorded"
          : !own
            ? "you not recorded"
            : "other player not recorded"
        : same
          ? `same team (${own.team})`
          : "opposite teams";
    return `- ${game.endTime.toISOString().slice(0, 10)}: ${result}`;
  });
  const name = escapeText(other.latestIGN ?? request.name);
  return `You and ${name} were on the same team in ${together} of the latest ${games.length} finished FWs (server-wide, across seasons).${games.length < request.count ? " Fewer matches were available than requested." : ""}\n${details.join("\n")}`;
}

export async function answerHostCounts(): Promise<string> {
  const groups = await prismaClient.game.groupBy({
    by: ["host"],
    where: { finished: true, winner: { in: [Team.RED, Team.BLUE] } },
    _count: { _all: true },
    orderBy: { host: "asc" },
    take: 201,
  });
  if (groups.length > 200)
    return "There are too many recorded host labels to list safely.";
  const counts = new Map<string, { name: string; count: number }>();
  let unknown = 0;
  for (const row of groups) {
    const name = row.host?.trim() ?? "";
    // Host is free text in the database. Do not expose arbitrary stored text.
    if (
      !/^[a-z0-9_]{3,16}$/i.test(name) ||
      /^(?:unknown|none|null|nobody)$/i.test(name)
    ) {
      unknown += row._count._all;
      continue;
    }
    const key = name.toLowerCase();
    const previous = counts.get(key);
    counts.set(key, {
      name: previous?.name ?? name,
      count: (previous?.count ?? 0) + row._count._all,
    });
  }
  const ranked = [...counts.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name)
  );
  const shown = ranked.slice(0, 40);
  return `Finished FW matches by recorded Shotbow host (all seasons; not standalone events or organiser counts):\n${shown.map((row) => `- ${escapeText(row.name)}: ${row.count}`).join("\n") || "No recognised host names recorded."}${ranked.length > shown.length ? `\n${ranked.length - shown.length} additional host names omitted.` : ""}${unknown ? `\n${unknown} matches had unknown or non-IGN host labels.` : ""}\nCounts use recorded names, not verified account identities; renames may split totals.`;
}
