// Exact playful prompts only; never intercept a real stats, strategy or
// permission question just because it mentions a community meme.
const replies = new Map<string, string>([
  [
    "do you believe in prot12",
    "Prot12 cannot protect you from poor decision-making.",
  ],
  [
    "where are my deppies",
    "Have you considered whether the map even has water?",
  ],
  ["what is the meaning of life", "42 nexus HP."],
  ["what's the meaning of life", "42 nexus HP."],
  ["are you sentient", "Not during team picking."],
  ["execute order 66", "Nice try."],
  [
    "up up down down left right left right b a",
    "Cheat codes enabled. Just kidding.",
  ],
  ["good bot", "✨ Navi will remember this. Figuratively."],
  ["bad bot", "I'll go back to mining iron."],
  ["is herobrine real", "Removed Herobrine."],
  ["where is herobrine", "He was here a moment ago."],
  ["do you eat gapples", "Only before I drop them."],
  [
    "what is your favourite class",
    "Navi. Unfortunately, it hasn't been added yet.",
  ],
  [
    "what is your favorite class",
    "Navi. Unfortunately, it hasn't been added yet.",
  ],
  ["mom inc", "Understandable. Good luck."],
]);

export function naviEasterEgg(question: string): string | undefined {
  const normalized = question
    .trim()
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(/[?!.,]+$/g, "")
    .replace(/\s+/g, " ");
  return replies.get(normalized);
}
