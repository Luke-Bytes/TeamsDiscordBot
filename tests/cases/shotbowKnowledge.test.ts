import { test } from "../framework/test";
import { reviewedKnowledge } from "../framework/knowledgeFixture";
import { assert } from "../framework/assert";
import { answerAiQuestion } from "../../src/ai/AiAssistant";
import {
  APPROVED,
  asksAboutShotbow,
  retrieveApprovedKnowledge,
} from "../../src/ai/Knowledge";

const knowledge = reviewedKnowledge();
const shotbowSources = APPROVED.filter((source) => source.topic === "shotbow");

test("Shotbow articles are explicitly allowlisted, bounded and fully chunked", () => {
  assert(
    shotbowSources.length === 6,
    "Six small public reference guides approved"
  );
  for (const source of shotbowSources) {
    const chunks = knowledge.filter((chunk) => chunk.source === source.path);
    assert(
      source.scope === "player" && chunks.length >= source.headings.length,
      "The public wiki guides must be available to both audiences"
    );
    for (const heading of source.headings)
      assert(
        chunks.some((chunk) => chunk.heading === heading),
        `Missing reviewed Shotbow section: ${source.path}#${heading}`
      );
    assert(
      chunks.every(
        (chunk) => chunk.topic === "shotbow" && chunk.content.length <= 1400
      ),
      "Each public-game excerpt is limited and tagged"
    );
    assert(
      source.headings.every((heading) =>
        chunks.some(
          (chunk) =>
            chunk.heading === heading &&
            /https:\/\/(?:wiki\.shotbow\.net|(?:www\.)?shotbow\.net|(?:www\.)?youtube\.com)/.test(
              chunk.content
            )
        )
      ),
      "Every approved section has an official or creator source link"
    );
  }
});

test("Ordinary FW and chat questions never include Shotbow reference paragraphs", () => {
  for (const question of [
    "How do I register for the next FW match?",
    "What commands are there?",
    "What is the currently selected map for our game?",
    "Fun facts about FW",
    "Who is winning our game?",
    "Tell me a joke about cats",
    "When is the next FW clan tournament?",
  ]) {
    assert(
      !asksAboutShotbow(question),
      `Unrelated question misclassified: ${question}`
    );
    assert(
      retrieveApprovedKnowledge(knowledge, question, false).every(
        (chunk) => chunk.topic !== "shotbow"
      ),
      `Leaked unrelated public-server context: ${question}`
    );
  }
});

test("Specific Shotbow, Annihilation, class, map and patch questions retrieve the right reference", () => {
  for (const [question, expectedHeading] of [
    [
      "When was Shotbow founded and what was its first game?",
      "Shotbow founding and first games",
    ],
    [
      "Which YouTubers played MineZ back in the day?",
      "Fun facts and well-known creators",
    ],
    [
      "How do the five Annihilation phases work?",
      "Annihilation phases and resource timing",
    ],
    [
      "Name all the Annihilation classes",
      "Annihilation class roster and unlocks",
    ],
    ["What does the Scout class do?", "Mobility and infiltration classes"],
    ["should i buy scout or acrobat?", "Mobility and infiltration classes"],
    [
      "Scout vs Acrobat, which should I unlock?",
      "Mobility and infiltration classes",
    ],
    [
      "How does the Handyman class work?",
      "Mining, building and utility classes",
    ],
    [
      "What maps are in the Annihilation rotation?",
      "Annihilation map pool and rotation",
    ],
    ["Is Coastal map a classic?", "Classic Annihilation maps and favourites"],
    ["What changed in Polished Platinum?", "Annihilation updates 2026"],
    ["What changed in Rising Radium 4.2.0?", "Annihilation updates 2025"],
    ["When was Annihilation Duel Mode released?", "Annihilation updates 2024"],
  ] as Array<[string, string]>) {
    assert(
      asksAboutShotbow(question),
      `Missed explicit Shotbow topic: ${question}`
    );
    const retrieved = retrieveApprovedKnowledge(knowledge, question, false);
    assert(
      retrieved.some((chunk) => chunk.heading === expectedHeading),
      `No relevant Shotbow evidence for ${question}: ${retrieved.map((chunk) => chunk.heading).join(", ")}`
    );
    assert(
      retrieved.length <= 4,
      "Existing prompt excerpt budget remains bounded"
    );
  }
});

test("Competitive Annihilation map rankings carry their subjective status", () => {
  const chunks = retrieveApprovedKnowledge(
    knowledge,
    "top 3 maps for competitive anni",
    false
  );
  assert(
    chunks.some((chunk) =>
      chunk.content.includes("not an official competitive ranking")
    ),
    "Map recommendations must not present wiki rotation tiers as a measured competition ranking"
  );
});

test("The model receives Shotbow guides only for a specifically relevant question", async () => {
  const caller = {
    discordUserId: "reader",
    guildId: "test-guild",
    verifyMembership: async () => ({ member: true, organiser: false }),
  };
  for (const [question, expected] of [
    ["When was Shotbow founded?", true],
    ["How do I register?", false],
  ] as Array<[string, boolean]>) {
    const result = await answerAiQuestion({
      question,
      organiser: false,
      caller,
      knowledge,
      infer: async (messages) => {
        const evidence = messages
          .filter((message) => message.role === "user")
          .map((message) => message.content)
          .join("\n");
        assert(
          evidence.includes("docs/ai/shotbow-history.md") === expected,
          "Topical public-server context must not be sent for routine FW help"
        );
        return { content: "A short response", calls: [] };
      },
    });
    assert(
      result.sources.some((source) => source.includes("shotbow-history.md")) ===
        expected,
      "Only sources actually sent should be attributed"
    );
  }
});
