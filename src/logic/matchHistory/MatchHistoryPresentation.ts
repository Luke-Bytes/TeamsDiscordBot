import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from "discord.js";
import { Team } from "@prisma/client";
import { escapeText } from "../../util/Utils";
import { MatchHistory } from "./MatchHistory";

export const HISTORY_BUTTONS = [
  "history_latest",
  "history_newer",
  "history_older",
  "history_oldest",
] as const;

export type HistoryView = {
  history: MatchHistory;
  ign: string;
  season: number;
  own: boolean;
  avatar?: string;
};

export function historyPage(view: HistoryView, page: number) {
  const { history, ign, season, own, avatar } = view;
  const { matches, wins, losses, captains, mvps } = history;
  const match = matches[page];
  const decided = wins + losses;
  const summary = [
    `**${matches.length} ${matches.length === 1 ? "game" : "games"} · ${wins}W / ${losses}L${decided ? ` · ${((wins / decided) * 100).toFixed(1)}% WR` : ""}**`,
    `👑 ${captains} Captain · ⭐ ${mvps} MVP`,
  ];
  if (decided !== matches.length)
    summary.push(`${matches.length - decided} with unknown result`);
  const result =
    match.result === "win"
      ? "🏆 Victory"
      : match.result === "loss"
        ? "Defeat"
        : "Result unavailable";
  const embed = new EmbedBuilder()
    .setAuthor({ name: "⚔️ Friendly Wars · Match History" })
    .setTitle(`${result} - ${match.map}`)
    .setColor(
      match.result === "win"
        ? 0x57f287
        : match.result === "loss"
          ? 0xed4245
          : 0x5865f2
    )
    .setDescription(
      [
        `**${escapeText(ign)}** · Season ${season}`,
        ...summary,
        match.date !== undefined
          ? `\n<t:${Math.floor(match.date / 1000)}:f>`
          : "",
      ]
        .filter(Boolean)
        .join("\n")
    )
    .setFooter({
      text: `Match ${page + 1} of ${matches.length} · Season ${season}`,
    });
  if (avatar) embed.setThumbnail(avatar);
  if (match.team === Team.RED || match.team === Team.BLUE)
    embed.addFields({
      name: own ? "Your team" : "Team",
      value: match.team === Team.RED ? "🔴 Red Team" : "🔵 Blue Team",
      inline: true,
    });
  if (match.rated === false) {
    embed.addFields({ name: "Rating", value: "Unrated game", inline: true });
  } else if (match.rated === true) {
    const change = match.eloChange;
    embed.addFields({
      name: "Elo change",
      value:
        (change === undefined
          ? "Unavailable"
          : `${change > 0 ? "+" : ""}${change} Elo`) +
        (match.doubleElo ? " · Double Elo" : ""),
      inline: true,
    });
  }
  if (match.captain || match.mvp)
    embed.addFields({
      name: "Achievements",
      value: [match.captain ? "👑 Captain" : "", match.mvp ? "⭐ MVP" : ""]
        .filter(Boolean)
        .join(" · "),
      inline: true,
    });
  if (match.selection)
    embed.addFields({
      name: "Team selection",
      value: match.selection,
      inline: true,
    });
  if (match.duration !== undefined)
    embed.addFields({
      name: "Duration",
      value: `${match.duration} ${match.duration === 1 ? "minute" : "minutes"}`,
      inline: true,
    });
  if (match.ign && match.ign !== ign)
    embed.addFields({
      name: "Played as",
      value: escapeText(match.ign),
      inline: true,
    });
  if (match.scenario)
    embed.addFields({ name: "Scenario", value: match.scenario, inline: true });

  const components = new ActionRowBuilder<ButtonBuilder>().addComponents(
    ...HISTORY_BUTTONS.map((id, index) =>
      new ButtonBuilder()
        .setCustomId(id)
        .setLabel(["« Latest", "‹ Newer", "Older ›", "Oldest »"][index])
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(index < 2 ? page === 0 : page === matches.length - 1)
    )
  );
  return { embeds: [embed], components: [components] };
}
