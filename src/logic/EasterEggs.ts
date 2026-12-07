import { randomInt } from "node:crypto";

// Independent cosmetic rolls must not consume the gameplay RNG.
type Roll = () => number;
const cosmeticRoll: Roll = () => randomInt(10_000) / 10_000;
const MINUTE = 60_000;

export function registrationEasterEgg(
  scheduledStart: Date | undefined,
  now = Date.now(),
  roll: Roll = cosmeticRoll
): string {
  const remaining = (scheduledStart?.getTime() ?? NaN) - now;
  const lines: string[] = [];
  if (remaining > 0 && remaining <= 30_000) lines.push("Clutch arrival");
  if (roll() < 0.005) lines.push("Don't gap drop this time though");
  return lines.length ? "\n" + lines.join("\n") : "";
}

export function unregistrationEasterEgg(roll: Roll = cosmeticRoll): string {
  return roll() < 0.05 ? "\nmom inc?" : "";
}

export function coinflipEasterEgg(roll: Roll = cosmeticRoll): boolean {
  return roll() < 0.05;
}

export function statsEasterEggs(
  stats: { elo: number; wins: number; losses: number },
  ranked: boolean,
  roll: Roll = cosmeticRoll
): { shiny: boolean; lines: string[] } {
  const lines: string[] = [];
  if (ranked && stats.elo === 1000) lines.push("Factory settings, huh?");
  if (stats.wins === stats.losses && stats.wins + stats.losses >= 20)
    lines.push("Perfectly average. Impeccably balanced.");
  return { shiny: roll() < 0.01, lines };
}

export function postGameEasterEggs(input: {
  startedAt?: Date;
  endedAt?: Date;
  winner?: "RED" | "BLUE";
  rated: boolean;
  redMeanElo?: number;
  blueMeanElo?: number;
}): string[] {
  if (!input.winner) return [];
  const duration =
    (input.endedAt?.getTime() ?? NaN) - (input.startedAt?.getTime() ?? NaN);
  const lines: string[] = [];
  if (duration > 120 * MINUTE) {
    lines.push("🎬 This game qualifies as a feature-length film.");
  } else if (duration > 0 && duration < 15 * MINUTE) {
    lines.push("⚡ Speedrun any%.");
  }
  const winningElo =
    input.winner === "RED" ? input.redMeanElo : input.blueMeanElo;
  const losingElo =
    input.winner === "RED" ? input.blueMeanElo : input.redMeanElo;
  if (
    input.rated &&
    typeof winningElo === "number" &&
    typeof losingElo === "number" &&
    Number.isFinite(winningElo) &&
    Number.isFinite(losingElo) &&
    losingElo - winningElo >= 20
  ) {
    lines.push("🎭 The scriptwriters have outdone themselves.");
  }
  return lines;
}
