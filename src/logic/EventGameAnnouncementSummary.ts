import type { EventGame, EventGameDelivery } from "@prisma/client";
import { announcementEmbed } from "../util/AnnouncementEmbed";
import { presentationColour } from "../util/DiscordPresentation";
import { escapeText } from "../util/Utils";
import { invitedGameTeams, matchFormat } from "./EventGameRules";

const deliveryLabels: Record<EventGameDelivery["status"], string> = {
  READY: "✅ Teams notified",
  SENT: "Sent — registration reaction missing",
  PENDING: "Not sent yet",
  SENDING: "Delivery needs verification",
  SKIPPED: "Skipped",
};

export function eventGameAnnouncementSummary(
  g: EventGame,
  deliveryError?: string
) {
  const ready = g.deliveries.filter((d) => d.status === "READY").length;
  const total = g.deliveries.length;
  const complete = !deliveryError && total > 0 && ready === total;
  const title = `${g.type === "PRACTICE" ? "Practice" : "Official"} game #${g.number}${g.title ? " — " + escapeText(g.title) : ""}`;
  const settings = escapeText(g.settings);
  const description = [
    deliveryError
      ? "Game saved, but announcement delivery could not be completed. " +
        escapeText(deliveryError).slice(0, 500)
      : complete
        ? `Announced to all ${total} ${total === 1 ? "team" : "teams"}.`
        : `Announcements ready for ${ready} of ${total} teams.`,
    !g.sides.length ? "Teams will be decided once availability is known." : "",
    settings.length > 1024 ? "**⚙️ Settings**\n" + settings : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const embed = announcementEmbed(
    (complete ? "✅ " : "⚠️ ") + title,
    description,
    g.scheduledAt,
    "**" + escapeText(g.map) + "**"
  );
  if (!complete) embed.setColor(presentationColour.warning);
  if (settings && settings.length <= 1024)
    embed.addFields({ name: "⚙️ **SETTINGS**", value: settings });
  if (g.sides.length)
    embed.addFields({
      name: "⚔️ **FORMAT**",
      value: matchFormat(g.sides),
      inline: true,
    });

  // A thrown delivery error may have occurred after some sends; don't report
  // stale checkpoint counts from the originally scheduled record.
  if (!deliveryError && !complete) {
    const teams = new Map(invitedGameTeams(g).map((t) => [t.teamId, t.name]));
    for (const status of Object.keys(
      deliveryLabels
    ) as EventGameDelivery["status"][]) {
      const rows = g.deliveries.filter((d) => d.status === status);
      if (!rows.length) continue;
      const names = rows.map((d) =>
        escapeText(teams.get(d.teamId) ?? "Unknown team")
      );
      const visible: string[] = [];
      let length = 0;
      for (const name of names) {
        if (length + name.length + 2 > 350) break;
        visible.push(name);
        length += name.length + 2;
      }
      embed.addFields({
        name: `${deliveryLabels[status]} (${rows.length})`,
        value: visible.length
          ? visible.join(", ") +
            (visible.length < rows.length
              ? ` and ${rows.length - visible.length} more`
              : "")
          : `${rows.length} teams`,
      });
    }
  }
  const next =
    deliveryError || g.deliveries.some((d) => d.status === "SENDING")
      ? `Check /event-game view game:${g.number} before retrying delivery.`
      : g.deliveries.some((d) => d.status === "PENDING" || d.status === "SENT")
        ? `Use /event-game publish game:${g.number} to retry incomplete announcements.`
        : complete && g.availabilityStatus === "OPEN"
          ? `Use /event-game registered game:${g.number} to check registrations.`
          : `Use /event-game view game:${g.number} for details.`;
  embed.setFooter({ text: next });
  return embed;
}
