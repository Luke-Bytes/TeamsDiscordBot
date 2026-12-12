import { EmbedBuilder } from "discord.js";

export const presentationColour = {
  information: 0x5865f2,
  success: 0x00ff7f,
  warning: 0xffa500,
  error: 0xed4245,
} as const;

/** Literal user-supplied text, with mentions and Markdown decoration neutralised. */
export function presentationText(value: string): string {
  return value
    .replace(/[\p{Cf}]/gu, "")
    .replace(/@/g, "＠")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/[\\`*_~|[\]#]/g, "\\$&");
}

export function eventStatusLabel(status: string): string {
  switch (status) {
    case "DRAFT":
      return "Draft";
    case "OPEN":
      return "Registration open";
    case "CLOSED":
      return "Registration closed";
    case "FINISHED":
      return "Finished";
    case "CONFIRMED":
      return "Confirmed";
    case "RESERVE":
      return "On the reserve list";
    case "WITHDRAWN":
      return "Withdrawn";
    case "ACTIVE":
      return "In progress";
    case "AWAITING_CONFIRMATION":
      return "Awaiting confirmation";
    case "INVALIDATED":
      return "Needs organiser attention";
    case "COMPLETED":
      return "Completed";
    case "CANCELLED":
      return "Cancelled";
    default:
      return "Status unavailable";
  }
}

/** One embed per message: Discord counts all embeds towards a 6,000-character
 * aggregate limit. Keep room for headings and page footers, prefer line breaks. */
export function summaryEmbeds(
  title: string,
  description: string,
  tone: keyof typeof presentationColour = "information"
): EmbedBuilder[] {
  const limit = 3500;
  const pages: string[] = [];
  let remaining = description.trim() || "Nothing to show yet.";
  while (remaining.length > limit) {
    const newline = remaining.lastIndexOf("\n", limit);
    let split = newline > limit / 2 ? newline : limit;
    // Don't split a surrogate pair or a markdown escape.
    if (/[\uD800-\uDBFF\\]/.test(remaining[split - 1])) split--;
    pages.push(remaining.slice(0, split));
    remaining = remaining.slice(split).trimStart();
  }
  pages.push(remaining);
  return pages.map((page, index) => {
    const embed = new EmbedBuilder()
      .setTitle(title.slice(0, 250))
      .setColor(presentationColour[tone])
      .setDescription(page);
    if (pages.length > 1)
      embed.setFooter({ text: `Page ${index + 1}/${pages.length}` });
    return embed;
  });
}
