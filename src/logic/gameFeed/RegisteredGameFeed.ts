import { gameFeed } from "../../logic/gameFeed/GameFeed";
import { CurrentGameManager } from "../../logic/CurrentGameManager";
import { EmbedBuilder, TextChannel } from "discord.js";
import { formatBoundedPlayerList } from "../../util/Utils";
import { addPlayerListFields } from "../../util/PlayerListFields";
import { normalGameFeedControls } from "./NormalGameFeedControls";

export function formatPlayerList(
  players: { ignUsed?: string | null }[],
  limit: number
): string {
  // The fenced code block uses eight characters of the Discord limit.
  const list = formatBoundedPlayerList(
    players.map((p) => p.ignUsed ?? "Unknown Player"),
    limit - 8
  );
  return `\`\`\`\n${list}\n\`\`\``;
}

// Keep this payload compatible with DiscordGameRecovery; the slash command uses
// the same builder to prevent its roster presentation from drifting.
export const registeredPlayersEmbed = (): EmbedBuilder => {
  const game = CurrentGameManager.getCurrentGame();
  const teams: ("UNDECIDED" | "RED" | "BLUE")[] = ["UNDECIDED", "RED", "BLUE"];
  const lateSignups = game.lateSignups;

  const allPlayers = teams.map((team) => game.getPlayersOfTeam(team)).flat();
  const regularPlayers = allPlayers.filter(
    (p) => !lateSignups.has(p.discordSnowflake)
  );
  const latePlayers = allPlayers.filter((p) =>
    lateSignups.has(p.discordSnowflake)
  );

  const embed = new EmbedBuilder()
    .setTitle(`Registered Players (${regularPlayers.length})`)
    .setColor(0x00ae86);

  if (regularPlayers.length > 0) {
    embed.setDescription(formatPlayerList(regularPlayers, 4096));
  } else {
    embed.setDescription(
      latePlayers.length ? "No players" : "No players have registered yet."
    );
  }

  if (latePlayers.length > 0) {
    addPlayerListFields(embed, [
      {
        name: `Late Signups (${latePlayers.length})`,
        entries: latePlayers.map((p) => p.ignUsed ?? "Unknown Player"),
        codeBlock: true,
      },
    ]);
  }

  return embed;
};

export const addRegisteredPlayersFeed = async (
  channel: TextChannel,
  messageId?: string
): Promise<void> => {
  const game = CurrentGameManager.getCurrentGame();
  const token = game.getLifecycleToken();
  gameFeed.addFeedMessage(
    channel,
    "registeredPlayers",
    async () =>
      game.getLifecycleToken() === token
        ? {
            embeds: [registeredPlayersEmbed()],
            components: normalGameFeedControls(game, channel, true),
          }
        : null,
    messageId
  );
};
