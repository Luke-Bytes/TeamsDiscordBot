import { test } from "../framework/test";
import { assertEqual } from "../framework/assert";
import { Channels } from "../../src/Channels";
import { DraftTeamPickingSession } from "../../src/logic/teams/DraftTeamPickingSession";
import { PlayerInstance } from "../../src/database/PlayerInstance";

function mkPlayer(id: string, ign: string, captain = false): PlayerInstance {
  return {
    discordSnowflake: id,
    ignUsed: ign,
    captain,
    elo: 1000,
  } as PlayerInstance;
}

function fakeChannel(id: string) {
  return {
    id,
    isSendable: () => true,
    messages: { fetch: async (_: any) => [] },
    send: async (_payload: any) => ({}),
  } as any;
}

test("Snake draft follows the alternating double-pick order from either starting side", async () => {
  const originalChannel = Channels.teamPicking;
  Channels.teamPicking = fakeChannel("TEAM_PICK");
  try {
    for (const first of ["RED", "BLUE"] as const) {
      const other = first === "RED" ? "BLUE" : "RED";
      const session = new DraftTeamPickingSession("snake");
      const redCaptain = mkPlayer("RC", "RedCap", true);
      const blueCaptain = mkPlayer("BC", "BlueCap", true);
      const undecided = Array.from({ length: 6 }, (_, i) =>
        mkPlayer(`U${i + 1}`, `U${i + 1}`)
      );
      session.redCaptain = redCaptain;
      session.blueCaptain = blueCaptain;
      session.turn = first;
      (session as any).firstPickTeam = first;
      (session as any).proposedTeams = {
        RED: [redCaptain],
        BLUE: [blueCaptain],
        UNDECIDED: [...undecided],
      };
      (session as any).embedMessage = { edit: async () => {} };

      const picks = [first, other, other, first];
      const expected = [other, other, first, first];
      for (const [i, side] of picks.entries()) {
        await (session as any).processPick(
          side,
          undecided[i],
          "UNDECIDED",
          "manual"
        );
        assertEqual(session.turn, expected[i], `${first} start: pick ${i + 1}`);
      }
    }
  } finally {
    Channels.teamPicking = originalChannel;
  }
});

test("Snake draft keeps order when picking from late pool", async () => {
  Channels.teamPicking = fakeChannel("TEAM_PICK");
  const session = new DraftTeamPickingSession("snake");
  const redCaptain = mkPlayer("RC", "RedCap", true);
  const blueCaptain = mkPlayer("BC", "BlueCap", true);
  session.redCaptain = redCaptain;
  session.blueCaptain = blueCaptain;
  session.turn = "RED";
  (session as any).firstPickTeam = "RED";
  (session as any).proposedTeams = {
    RED: [redCaptain],
    BLUE: [blueCaptain],
    UNDECIDED: [],
  };
  (session as any).embedMessage = { edit: async () => {} };

  await session.registerLateSignup!(mkPlayer("L1", "LateOne"));
  await session.registerLateSignup!(mkPlayer("L2", "LateTwo"));

  const originalRandom = Math.random;
  Math.random = () => 0;
  await (session as any).executeAutoPick("RED");
  Math.random = originalRandom;

  assertEqual(session.turn, "BLUE", "Late pick 1 -> BLUE");
});
