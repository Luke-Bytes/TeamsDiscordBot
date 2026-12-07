import {
  registrationEasterEgg,
  unregistrationEasterEgg,
  coinflipEasterEgg,
  statsEasterEggs,
  postGameEasterEggs,
} from "../../src/logic/EasterEggs";
import { naviEasterEgg } from "../../src/ai/NaviEasterEggs";
import { assert, assertEqual } from "../framework/assert";
import { test } from "../framework/test";

const roll = (value: number) => () => value;

test("Registration eggs respect exact odds and the final 30-second window", () => {
  const now = 100_000;
  assertEqual(
    registrationEasterEgg(undefined, now, roll(0.0049)),
    "\nDon't gap drop this time though",
    "Rare registration"
  );
  assertEqual(
    registrationEasterEgg(undefined, now, roll(0.005)),
    "",
    "Boundary excluded"
  );
  assertEqual(
    registrationEasterEgg(new Date(now + 30_000), now, roll(1)),
    "\nClutch arrival",
    "30 seconds"
  );
  assertEqual(
    registrationEasterEgg(new Date(now + 30_001), now, roll(1)),
    "",
    "Too early"
  );
  assertEqual(
    registrationEasterEgg(new Date(now), now, roll(1)),
    "",
    "Not before start"
  );
  assertEqual(
    registrationEasterEgg(new Date(now - 1), now, roll(1)),
    "",
    "Already past start"
  );
  assert(
    registrationEasterEgg(new Date(now + 1), now, roll(0)).includes(
      "Don't gap drop"
    ),
    "Clutch and random egg can coexist"
  );
});

test("Withdrawal and coinflip eggs have a five percent threshold", () => {
  assertEqual(
    unregistrationEasterEgg(roll(0.0499)),
    "\nmom inc?",
    "Rare withdrawal"
  );
  assertEqual(unregistrationEasterEgg(roll(0.05)), "", "Boundary excluded");
  assert(coinflipEasterEgg(roll(0.0499)), "Edge coin");
  assert(!coinflipEasterEgg(roll(0.05)), "Ordinary coin");
});

test("Stats eggs use exact Elo, real equal records, and independent shiny odds", () => {
  const stats = { elo: 1000, wins: 10, losses: 10 };
  const shiny = statsEasterEggs(stats, true, roll(0.0099));
  assert(shiny.shiny, "Shiny");
  assertEqual(
    shiny.lines.join("|"),
    "Factory settings, huh?|Perfectly average. Impeccably balanced.",
    "Both exact milestones"
  );
  assert(!statsEasterEggs(stats, true, roll(0.01)).shiny, "Shiny boundary");
  assertEqual(
    statsEasterEggs(stats, false, roll(1)).lines.length,
    1,
    "Relaxed has no Elo joke"
  );
  assertEqual(
    statsEasterEggs({ elo: 999.9, wins: 9, losses: 9 }, true, roll(1)).lines
      .length,
    0,
    "Neither rounded Elo nor too few games qualify"
  );
  assertEqual(
    statsEasterEggs({ elo: 1001, wins: 500, losses: 501 }, true, roll(1)).lines
      .length,
    0,
    "Rounded win rate does not qualify"
  );
});

test("Post-game eggs use valid elapsed time and rated team Elo disadvantage", () => {
  const start = new Date(100_000);
  const base = {
    startedAt: start,
    winner: "RED" as const,
    rated: true,
    redMeanElo: 1000,
    blueMeanElo: 1020,
  };
  const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
  assertEqual(
    postGameEasterEggs({ ...base, endedAt: at(121) }).length,
    2,
    "Long upset"
  );
  assertEqual(
    postGameEasterEggs({ ...base, endedAt: at(120) }).length,
    1,
    "Two hours exactly"
  );
  assertEqual(
    postGameEasterEggs({ ...base, endedAt: at(14), rated: false }).join(""),
    "⚡ Speedrun any%.",
    "Short unrated match"
  );
  assertEqual(
    postGameEasterEggs({ ...base, endedAt: at(15), rated: false }).length,
    0,
    "15 minutes exactly"
  );
  assertEqual(
    postGameEasterEggs({ ...base, endedAt: at(-1), rated: false }).length,
    0,
    "Invalid duration"
  );
  assertEqual(
    postGameEasterEggs({
      ...base,
      startedAt: undefined,
      endedAt: at(121),
      rated: false,
    }).length,
    0,
    "Recovered without live start"
  );
  assertEqual(
    postGameEasterEggs({ ...base, winner: "BLUE", endedAt: at(60) }).length,
    0,
    "Favourite wins"
  );
  assertEqual(
    postGameEasterEggs({ ...base, blueMeanElo: 1019 }).length,
    0,
    "Small disadvantage"
  );
  assertEqual(
    postGameEasterEggs({ ...base, redMeanElo: undefined }).length,
    0,
    "Missing Elo"
  );
  assertEqual(
    postGameEasterEggs({ ...base, winner: undefined, endedAt: at(121) }).length,
    0,
    "No confirmed winner"
  );
});

test("Navi secret phrases are normalized but do not hijack real questions", () => {
  assertEqual(
    naviEasterEgg("  Do you believe in PROT12?! "),
    "Prot12 cannot protect you from poor decision-making.",
    "Exact phrase"
  );
  assertEqual(
    naviEasterEgg("Where are my deppies?"),
    "Have you considered whether the map even has water?",
    "Community meme"
  );
  assertEqual(
    naviEasterEgg("What is the meaning of life?"),
    "42 nexus HP.",
    "Secret answer"
  );
  assertEqual(
    naviEasterEgg("Can you explain how to get prot12?"),
    undefined,
    "Normal strategy"
  );
  assertEqual(
    naviEasterEgg("good bot, what is my Elo?"),
    undefined,
    "Stats request"
  );
  assertEqual(
    naviEasterEgg("Can I have admin?"),
    undefined,
    "Permission request"
  );
});
