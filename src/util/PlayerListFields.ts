import { EmbedBuilder } from "discord.js";
import { formatBoundedPlayerList } from "./Utils";

type PlayerList = {
  name: string;
  entries: string[];
  inline?: boolean;
  codeBlock?: boolean;
};

/**
 * Keep whole player entries in one message. Reserve room for other roster
 * sections and fixed metadata (footer, scenario status, etc.). Only genuinely
 * oversized rosters use the existing explicit omission marker.
 */
export function addPlayerListFields(
  embed: EmbedBuilder,
  lists: PlayerList[],
  requireComplete = false
): EmbedBuilder {
  for (const [index, list] of lists.entries()) {
    const { name, entries, inline, codeBlock } = list;
    const wrap = (value: string) =>
      codeBlock ? `\`\`\`\n${value}\n\`\`\`` : value;
    const fence = codeBlock ? 8 : 0;
    // Each later section gets at least one full field. Field names and the
    // optional part/count suffix also consume the aggregate embed budget.
    let budget = requireComplete
      ? Infinity
      : 5600 - embed.length - (lists.length - index - 1) * 1100;
    const overhead = name.length + 48;
    const values: string[] = [];
    let remaining = entries;
    do {
      const limit = Math.min(1024, budget - overhead) - fence;
      const complete = remaining.join("\n");
      if (complete.length <= limit) {
        values.push(wrap(complete || "No players"));
        break;
      }
      // If another meaningful field cannot fit, retain an explicit omission
      // count in this final field instead of splitting a player entry.
      if (budget - overhead - limit - fence < overhead + fence + 64) {
        values.push(wrap(formatBoundedPlayerList(remaining, limit)));
        break;
      }
      let count = 0;
      let length = 0;
      for (const entry of remaining) {
        const next = length + (count ? 1 : 0) + entry.length;
        if (next > limit) break;
        length = next;
        count++;
      }
      if (!count) {
        if (requireComplete)
          throw new Error("A player list entry exceeds Discord field limits.");
        values.push(wrap(formatBoundedPlayerList(remaining, limit)));
        break;
      }
      values.push(wrap(remaining.slice(0, count).join("\n")));
      budget -= overhead + values[values.length - 1].length;
      remaining = remaining.slice(count);
    } while (remaining.length);

    embed.addFields(
      values.map((value, part) => ({
        name:
          values.length === 1
            ? name
            : `${name.trim()} (part ${part + 1}/${values.length}, total ${entries.length})`,
        value,
        inline,
      }))
    );
  }
  if (
    requireComplete &&
    (embed.length > 6000 || (embed.data.fields?.length ?? 0) > 25)
  )
    throw new Error(
      "Recovery preview exceeds Discord limits; cannot display all evidence for confirmation."
    );
  return embed;
}
