import { registrationEasterEgg } from "../../src/logic/EasterEggs";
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
