import { escapeText } from "../util/Utils";
import type { getSavedPlayerCareerStats } from "../logic/PlayerCareerStats";

type Career =
  | Awaited<ReturnType<typeof getSavedPlayerCareerStats>>
  | {
      status: "player_not_found" | "ambiguous_player" | "unavailable";
    };

type SeasonStats = {
  status: string;
  season?: number;
  wins?: number;
  losses?: number;
  elo?: number | null;
};

export function requestedPlayerAssessment(question: string): string | null {
  const match =
    /^is ([a-z0-9_]{3,16}) (?:a )?(?:good|decent|strong) (?:fw )?player[?.!]?$/i.exec(
      question.trim()
    );
  if (
    !match ||
    /^(?:this|that|there|anni|minecraft|scout|he|she|it)$/i.test(match[1])
  )
    return null;
  return match[1];
}

/** The exact recorded figures, not a model-generated skill tier. */
export function formatPlayerAssessment(
  career: Career,
  season: SeasonStats
): string {
  if (career.status === "player_not_found")
    return "I couldn't find that FW player. Try their exact Minecraft IGN.";
  if (career.status === "ambiguous_player")
    return "More than one player matches that IGN. Please clarify who you mean.";
  if (career.status !== "ok")
    return career.status === "no_stats"
      ? "They have no recorded FW career stats yet, so I can't assess their record."
      : "I couldn't verify their FW record right now.";
  const name = escapeText(career.player);
  if (!career.gamesPlayed)
    return `${name} has no recorded career games yet, so there's not enough evidence to assess their FW performance.`;
  const record =
    career.wins > career.losses
      ? "has a positive career win record"
      : career.wins === career.losses
        ? "has an even career win record"
        : "has more recorded career losses than wins";
  const recent =
    season.status === "ok"
      ? ` Season ${season.season}: ${season.wins} wins, ${season.losses} losses${season.elo == null ? "" : `, current Elo ${season.elo}`}.`
      : season.status === "no_stats"
        ? ` No stats recorded for them in season ${season.season}.`
        : " Current-season stats couldn't be verified.";
  return `${name} ${record}: ${career.wins} wins from ${career.gamesPlayed} FWs (${career.winRatePercent}% win rate), with ${career.mvps} MVP${career.mvps === 1 ? "" : "s"}.${recent} That's a useful indication, but team results alone don't establish individual skill.`;
}
