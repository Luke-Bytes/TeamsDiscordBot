import { EmbedBuilder } from "discord.js";
import { formatTimestamp } from "./Utils";
import { presentationColour } from "./DiscordPresentation";

export function announcementEmbed(
  title: string,
  description: string,
  time: Date | null | undefined,
  mapValue: string
) {
  return new EmbedBuilder()
    .setColor(presentationColour.success)
    .setTitle(title)
    .setDescription(description)
    .addFields(
      {
        name: "🕒 **TIME**",
        value: time
          ? `**${formatTimestamp(time)}** (<t:${Math.round(time.getTime() / 1000)}:R>)`
          : "TBD",
        inline: true,
      },
      { name: "🗺️ **MAP**", value: mapValue, inline: true }
    );
}
