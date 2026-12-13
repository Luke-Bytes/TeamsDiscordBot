import GameRequestCommand from "../../src/commands/GameRequestCommand";
import { prismaClient } from "../../src/database/prismaClient";
import { assert } from "../framework/assert";
import { createChatInputInteraction } from "../framework/mocks";
import { test } from "../framework/test";

function replyContent(interaction: { replies: any[] }): string {
  const reply = interaction.replies.find((r: any) => r.type === "reply");
  const payload = reply?.payload;
  return typeof payload === "string" ? payload : String(payload?.content ?? "");
}

test("/game-request fills template with stored leader ign and defaults", async () => {
  const originalByDiscord = (prismaClient as any).player.byDiscordSnowflake;
  (prismaClient as any).player.byDiscordSnowflake = async () => ({
    latestIGN: "Notch",
  });

  try {
    const cmd = new GameRequestCommand();
    const interaction = createChatInputInteraction("U1", {
      commandName: "game-request",
      strings: {
        time: "1783774800",
        banned_classes: "SWA",
        map: "Nature",
      },
    });

    // Standalone commands must not call getSubcommand (Discord throws).
    interaction.options.getSubcommand = () => {
      throw new Error("No subcommand");
    };
    await cmd.execute(interaction);
    const content = replyContent(interaction);

    assert(
      content.includes(":alarm_clock: Time: <t:1783774800:F>"),
      "uses unix timestamp"
    );
    assert(
      content.includes(":name_badge: Leader IGN: Notch"),
      "fills stored latestIGN"
    );
    assert(content.includes(":x: Banned Classes: SWA"), "includes bans");
    assert(content.includes(":map: Map: Nature"), "includes map");
    assert(
      content.includes(":five: Phase 5 Type: Nothing"),
      "defaults phase 5 type"
    );
    assert(content.includes(":people_wrestling: Duel: Yes"), "defaults duel");
    assert(
      content.includes(":eye: Looking for players: No"),
      "defaults looking for players"
    );
  } finally {
    (prismaClient as any).player.byDiscordSnowflake = originalByDiscord;
  }
});

test("/game-request leaves leader ign blank when no latestIGN exists", async () => {
  const originalByDiscord = (prismaClient as any).player.byDiscordSnowflake;
  (prismaClient as any).player.byDiscordSnowflake = async () => null;

  try {
    const cmd = new GameRequestCommand();
    const interaction = createChatInputInteraction("U1", {
      commandName: "game-request",
      strings: {
        time: "1783774800",
        banned_classes: "none",
        map: "Custom Map",
        phase_5_type: "Bleed",
        duel: "No",
        looking_for_players: "Yes",
      },
    });

    await cmd.execute(interaction);
    const content = replyContent(interaction);

    assert(
      content.includes(":name_badge: Leader IGN: "),
      "keeps leader ign field present"
    );
    assert(
      !content.includes(":name_badge: Leader IGN: user-U1"),
      "does not fallback to discord username"
    );
    assert(
      content.includes(":five: Phase 5 Type: Bleed"),
      "uses provided phase 5 type"
    );
    assert(content.includes(":people_wrestling: Duel: No"), "uses duel value");
    assert(
      content.includes(":eye: Looking for players: Yes"),
      "uses looking for players value"
    );
  } finally {
    (prismaClient as any).player.byDiscordSnowflake = originalByDiscord;
  }
});

test("/game-request autocompletes top-level map and banned classes", async () => {
  const command = new GameRequestCommand();
  const complete = async (name: string, value: string) => {
    let results: { name: string; value: string }[] = [];
    await command.handleAutocomplete({
      options: { getFocused: () => ({ name, value }) },
      respond: async (choices: typeof results) => {
        results = choices;
      },
    } as any);
    return results;
  };
  assert(
    (await complete("map", "RANDOM")).some(
      (choice) => choice.value === "random"
    ),
    "Map match"
  );
  assert(
    (await complete("banned_classes", "NONE")).some(
      (choice) => choice.value === "none"
    ),
    "Class match"
  );
  assert((await complete("map", "")).length <= 25, "Discord choice limit");
  assert(
    (await complete("banned_classes", "zzzzzz")).length === 0,
    "No matches"
  );
  assert((await complete("time", "")).length === 0, "Unknown option");
});

test("/game-request rejects invalid time before looking up a player", async () => {
  const original = (prismaClient as any).player.byDiscordSnowflake;
  (prismaClient as any).player.byDiscordSnowflake = async () => {
    throw new Error("Unexpected player lookup");
  };
  try {
    const interaction = createChatInputInteraction("U1", {
      commandName: "game-request",
      strings: { time: "not a date", map: "Nature", banned_classes: "none" },
    });
    await new GameRequestCommand().execute(interaction);
    assert(
      replyContent(interaction).includes("Could not parse"),
      "Helpful time error"
    );
  } finally {
    (prismaClient as any).player.byDiscordSnowflake = original;
  }
});
