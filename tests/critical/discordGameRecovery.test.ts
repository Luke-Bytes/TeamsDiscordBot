import { AnniClass, AnniMap } from "@prisma/client";
import {
  APIEmbed,
  EmbedBuilder,
  Message,
  MessageType,
  TextChannel,
} from "discord.js";
import { GameInstance } from "../../src/database/GameInstance";
import { PlayerInstance } from "../../src/database/PlayerInstance";
import { gameFeed } from "../../src/logic/gameFeed/GameFeed";
import { isEventGameMessage } from "../../src/logic/EventGameMessageIdentity";
import {
  findRecoveredFeedMessages,
  resumeRecoveredGameFeed,
} from "../../src/logic/gameFeed/RecoveredGameFeed";
import { test } from "../framework/test";
import { assert, assertEqual as expectEqual } from "../framework/assert";
const assertEqual = <T>(actual: T, expected: T) =>
  expectEqual(actual, expected, "discord recovery");
import {
  parseAnnouncement,
  parseBans,
  parseDiscordMessageLink,
  parseModifiers,
  parseRegistration,
  parseTeams,
} from "../../src/logic/DiscordGameRecovery";

const embed = (data: object) => ({ embeds: [data] }) as any;

test("discord recovery parses announced time, map, bans, modifier and double elo", () => {
  const result = parseAnnouncement(
    embed({
      title: "🎉 FRIENDLY WAR ANNOUNCEMENT",
      description: "🌟 A special DOUBLE ELO game! 🌟 Get ready to fight!",
      fields: [
        {
          name: "🕒 **TIME**",
          value: "**<t:1795212000:F>** (<t:1795212000:R>)",
        },
        { name: "🗺️ **MAP**", value: "**Arid1v1**" },
        { name: "🚫 **BANNED CLASSES**", value: "Swapper" },
        {
          name: "⚙️ **MODIFIERS**",
          value: "**Nexus Damage: No Nexus Damage before phase 4 (Four)**",
        },
      ],
      footer: { text: "Organised by Luke - Hosted by Meramii" },
    })
  );
  assertEqual(result.map, AnniMap.ARID1V1);
  assertEqual(result.bans?.[0], AnniClass.SWAPPER);
  assertEqual(result.modifiers?.[0].category, "Nexus Damage");
  assertEqual(
    result.modifiers?.[0].name,
    "No Nexus Damage before phase 4 (Four)"
  );
  assert(result.doubleElo, "double ELO detected");
  assertEqual(
    result.startTime.toISOString(),
    new Date(1795212000 * 1000).toISOString()
  );
  assertEqual(result.organiser, "Luke");
  assertEqual(result.host, "Meramii");
});

test("discord recovery understands old and new announcement rating wording", () => {
  const cases = [
    {
      description: "Get ready to fight!",
      elo: undefined,
      double: false,
      relaxed: false,
    },
    {
      description: "Double Elo planned, subject to the attendance requirement!",
      elo: "**Enabled — Double Elo** (requires 20+ active players at game start)",
      double: true,
      relaxed: false,
    },
    {
      description: "A special Double Elo game!",
      elo: "**Double Elo** (20+ players)",
      double: true,
      relaxed: false,
    },
    {
      description:
        "Relaxed season: this game is unranked and Double Elo is unavailable.",
      elo: "**Disabled** (Relaxed season)",
      double: false,
      relaxed: true,
    },
    {
      description: "Relaxed season - no Elo!",
      elo: "**Disabled** (Relaxed season)",
      double: false,
      relaxed: true,
    },
    {
      description: "Sign up in #registration to join!",
      elo: "**Double Elo** (20+ players)",
      double: true,
      relaxed: false,
    },
    {
      description: "Sign up in #registration to join!",
      elo: "**Enabled** (20+ players)",
      double: false,
      relaxed: false,
    },
    {
      description: "Sign up in #registration to join!",
      elo: "**Disabled**",
      double: false,
      relaxed: false,
    },
    {
      description: "Double Elo is unavailable",
      elo: "**Disabled**",
      double: false,
      relaxed: false,
    },
    {
      description: "Relaxed season: Double Elo is unavailable.",
      elo: undefined,
      double: false,
      relaxed: true,
    },
  ];
  for (const c of cases) {
    const result = parseAnnouncement(
      embed({
        title: "🎉 FRIENDLY WAR ANNOUNCEMENT",
        description: c.description,
        fields: [
          { name: "🕒 **TIME**", value: "<t:1795212000:F>" },
          { name: "🗺️ **MAP**", value: "Map vote" },
          ...(c.elo ? [{ name: "🏅 **ELO**", value: c.elo }] : []),
        ],
      })
    );
    assertEqual(result.doubleElo, c.double);
    assertEqual(result.relaxed, c.relaxed);
    assertEqual(result.organiserNoElo, !c.relaxed && c.elo === "**Disabled**");
    assertEqual(result.map, null);
  }
});

test("Friendly War recovery rejects event announcement titles and ownership markers", () => {
  const fields = [
    { name: "TIME", value: "<t:1795212000:F>" },
    { name: "MAP", value: "Arid1v1" },
  ];
  const cases = [
    { title: "🎉 Practice game #1 — FRIENDLY WAR ANNOUNCEMENT", fields },
    { title: "✅ Official game #1 — FRIENDLY WAR ANNOUNCEMENT", fields },
    {
      title: "FRIENDLY WAR ANNOUNCEMENT",
      fields,
      footer: { text: "EVENT_GAME:v1:game:team" },
    },
    {
      title: "FRIENDLY WAR ANNOUNCEMENT",
      fields,
      url: "https://discord.com/channels/g/c#event-game-" + "a".repeat(64),
    },
    { title: "FRIENDLY WAR ANNOUNCEMENT [PREVIEW]", fields },
  ];
  for (const data of cases) {
    let rejected = false;
    try {
      parseAnnouncement(embed(data));
    } catch {
      rejected = true;
    }
    assert(
      rejected,
      "Event or preview announcement cannot be reconstructed as a normal game"
    );
  }
  assert(
    isEventGameMessage({
      embeds: [],
      content: "**Official game #1 — The game is over**",
    }),
    "Legacy summary excluded"
  );
  assert(
    isEventGameMessage({
      embeds: [],
      content: "#1 • PRACTICE • SCHEDULED • The game is over",
    }),
    "Raw legacy summary excluded"
  );
  assert(
    !isEventGameMessage({
      embeds: [{ title: "🎉 FRIENDLY WAR ANNOUNCEMENT" }],
    }),
    "Normal announcement remains eligible"
  );
});

test("discord recovery parses registration feed and late signups", () => {
  const result = parseRegistration(
    embed({
      title: "Registered Players (3)",
      description: "```\nyenzz\nUngenes\nChimchar_\n```",
      fields: [{ name: "Late Signups (1)", value: "```\nSun_Nika_\n```" }],
    })
  );
  assertEqual(result.names.join(","), "yenzz,Ungenes,Chimchar_,Sun_Nika_");
  assertEqual(result.late.length, 1);
});

test("discord recovery rejects incomplete registration feeds", () => {
  let rejected = false;
  try {
    parseRegistration(
      embed({
        title: "Registered Players (20)",
        description: "```\nBob\n```",
        fields: [],
      })
    );
  } catch {
    rejected = true;
  }
  assert(rejected, "truncated registration feeds must fail");
});

test("discord recovery parses current-team fields with verified counts", () => {
  const result = parseTeams(
    embed({
      title: "Current Teams",
      fields: [
        { name: "🔴 Red Team [2]", value: "xNolva\nChimchar\\_" },
        { name: "🔵 Blue Team [2]", value: "Sun\\_Nika\\_\nDeshigh" },
      ],
    })
  );
  assertEqual(result.names.RED.join(","), "xNolva,Chimchar_");
  assertEqual(result.names.BLUE.join(","), "Sun_Nika_,Deshigh");
  assertEqual(result.captains.RED, "xNolva");
  assertEqual(result.method, null);
});

test("discord recovery parses snake-draft markers and captains", () => {
  const result = parseTeams(
    embed({
      title: "Snake Drafting Teams",
      fields: [
        { name: "🔵 Blue Team 🔵", value: "**\t⚫ Sun_Nika_**\n\t⚪ Deshigh" },
        { name: "🔴 Red Team 🔴", value: "**\t⚪ xNolva**\n\t⚪ Ungenes" },
      ],
    })
  );
  assertEqual(result.names.RED.join(","), "xNolva,Ungenes");
  assertEqual(result.names.BLUE.join(","), "Sun_Nika_,Deshigh");
  assertEqual(result.method, "SNAKE_DRAFT");
});

test("discord recovery requires a message link belonging to the same guild", () => {
  const valid = parseDiscordMessageLink(
    "https://discord.com/channels/123456789012345678/223456789012345678/323456789012345678",
    "123456789012345678"
  );
  assertEqual(valid.messageId, "323456789012345678");
  let rejected = false;
  try {
    parseDiscordMessageLink(
      "https://discord.com/channels/999456789012345678/223456789012345678/323456789012345678",
      "123456789012345678"
    );
  } catch {
    rejected = true;
  }
  assert(rejected, "cross-guild message link rejected");
});

test("discord recovery selects only original bot feed publications", () => {
  const message = (
    id: string,
    title: string,
    createdTimestamp: number,
    overrides: object = {}
  ) =>
    ({
      id,
      channelId: "feed",
      author: { id: "bot" },
      type: MessageType.Default,
      createdTimestamp,
      content: "",
      embeds: [{ title }],
      ...overrides,
    }) as Message<true>;
  const found = findRecoveredFeedMessages(
    [
      message("registration", "Registered Players (2)", 1),
      message("teams", "Current Teams", 2),
      message("older", "Registered Players (1)", 0),
      message("slash", "Registered Players (2)", 3, {
        interactionMetadata: {},
      }),
      message("other", "Current Teams", 4, { channelId: "picking" }),
      message("user", "Current Teams", 5, { author: { id: "user" } }),
      message("draft", "Snake Drafting Teams", 6),
      message("event-game", "Current Teams", 8, {
        embeds: [
          {
            title: "Current Teams",
            footer: { text: "EVENT_GAME:v1:game:team" },
          },
        ],
      }),
      message("event", "Current Teams", 7, {
        embeds: [
          { title: "Current Teams", footer: { text: "EVENT_DRAFT:v1" } },
        ],
      }),
    ],
    "feed",
    "bot"
  );
  assertEqual(found.registration?.id, "registration");
  assertEqual(found.teams?.id, "teams");
});

test("recovered game feeds edit existing messages and keep updating until stopped", async () => {
  const game = GameInstance.getInstance();
  const published = new Map<string, APIEmbed>();
  const edits: string[] = [];
  let sends = 0;
  let tick: () => void = () => {};
  const channel = {
    id: "recovery-feed",
    send: async ({ embeds }: { embeds: EmbedBuilder[] }) => {
      const id = `new-${++sends}`;
      published.set(id, embeds[0].toJSON());
      return { id };
    },
    messages: {
      edit: async (id: string, { embeds }: { embeds: EmbedBuilder[] }) => {
        edits.push(id);
        published.set(id, embeds[0].toJSON());
      },
      fetch: async ({ message }: { message: string }) => ({
        embeds: [new EmbedBuilder(published.get(message))],
      }),
    },
  } as unknown as TextChannel;
  const player = (name: string) =>
    ({ discordSnowflake: name, ignUsed: name, elo: 1000 }) as PlayerInstance;
  const oldInterval = global.setInterval;
  const oldClear = global.clearInterval;
  global.setInterval = ((callback: () => void) => {
    tick = callback;
    return 1;
  }) as unknown as typeof setInterval;
  global.clearInterval = (() => {}) as typeof clearInterval;
  game.reset();
  try {
    game.teams.RED = [player("Alpha")];
    game.teams.BLUE = [player("Bravo")];
    await resumeRecoveredGameFeed(channel, {
      registration: "original-registration",
      teams: "original-teams",
    });
    assertEqual(sends, 0);
    assertEqual(edits.join(","), "original-registration,original-teams");
    game.teams.RED.push(player("Charlie"));
    game.teams.BLUE.push(game.teams.RED.shift()!);
    tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assertEqual(sends, 0);
    assertEqual(edits.length, 4);
    assert(
      published.get("original-registration")?.description?.includes("Charlie"),
      "Registration update reaches original message"
    );
    assert(
      published.get("original-teams")?.fields?.[1].value.includes("Alpha"),
      "Team change reaches original message"
    );

    gameFeed.stopFeed(channel);
    tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assertEqual(edits.length, 4);

    // A missing feed is created, but the other original message is reused.
    await resumeRecoveredGameFeed(channel, { teams: "original-teams" });
    assertEqual(sends, 1);
    assertEqual(edits[4], "original-teams");
    assertEqual(published.get("new-1")?.title, "Registered Players (3)");
  } finally {
    gameFeed.stopFeed(channel);
    game.reset();
    global.setInterval = oldInterval;
    global.clearInterval = oldClear;
  }
});

test("Recovered feed setup cannot attach old publication IDs to a replacement match", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  let writes = 0;
  const channel = {
    id: "recovery-race",
    send: async () => {
      writes++;
      return { id: "new" };
    },
    messages: {
      edit: async () => {
        writes++;
      },
    },
  } as unknown as TextChannel;
  try {
    const pending = resumeRecoveredGameFeed(channel, {
      registration: "old-registration",
      teams: "old-teams",
    });
    game.reset();
    game.announced = true;
    let rejected = false;
    try {
      await pending;
    } catch {
      rejected = true;
    }
    assert(rejected, "Changed lifecycle prevents recovered feed setup");
    assert(writes === 0, "No old publication edited or recreated");
  } finally {
    gameFeed.stopFeed(channel);
    game.reset();
  }
});

test("discord recovery rejects unknown banned classes and malformed modifiers", () => {
  assertEqual(parseBans("none").length, 0);
  assertEqual(parseModifiers("none").length, 0);
  let rejectedBans = false;
  let rejectedModifiers = false;
  try {
    parseBans("NotAClass");
  } catch {
    rejectedBans = true;
  }
  try {
    parseModifiers("NoDamageBeforeFour");
  } catch {
    rejectedModifiers = true;
  }
  assert(
    rejectedBans && rejectedModifiers,
    "unsupported settings must fail closed"
  );
});
