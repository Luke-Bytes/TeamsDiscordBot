import { gameFeed } from "../../logic/gameFeed/GameFeed";
import { CurrentGameManager } from "../../logic/CurrentGameManager";
import { EmbedBuilder, TextChannel } from "discord.js";
import { PlayerInstance } from "../../database/PlayerInstance";
import { EloUtil } from "../../util/EloUtil";
import { escapeIgn } from "../../util/Utils";
import { addPlayerListFields } from "../../util/PlayerListFields";
import { normalGameFeedControls } from "./NormalGameFeedControls";

const createTeamsGameFeed = async (): Promise<EmbedBuilder> => {
  const game = CurrentGameManager.getCurrentGame();
  const redPlayers = game.getPlayersOfTeam("RED");
  const bluePlayers = game.getPlayersOfTeam("BLUE");
  const redCaptain = game.getCaptainOfTeam("RED");
  const blueCaptain = game.getCaptainOfTeam("BLUE");

  const formatPlayers = (
    players: PlayerInstance[],
    captain: PlayerInstance | undefined
  ): string[] => {
    const escapeName = (name: string): string => escapeIgn(name);

    const sortedPlayers = captain
      ? [captain, ...players.filter((player) => player !== captain)]
      : players;

    return sortedPlayers.map((player) => {
      const name = escapeName(player.ignUsed ?? "Unknown Player");
      return player === captain ? `**${name}**` : name;
    });
  };

  const redPlayersList = formatPlayers(redPlayers, redCaptain);
  const bluePlayersList = formatPlayers(bluePlayers, blueCaptain);
  const redEloMean = EloUtil.calculateMeanElo(redPlayers);
  const blueEloMean = EloUtil.calculateMeanElo(bluePlayers);

  const embed = new EmbedBuilder()
    .setTitle("Current Teams")
    .setColor(0x0099ff)
    .setFooter({
      text: `Red Team: ${redEloMean}    |     Blue Team: ${blueEloMean}`,
    });
  return addPlayerListFields(embed, [
    { name: `🔴 Red Team [${redPlayers.length}]`, entries: redPlayersList },
    { name: `🔵 Blue Team [${bluePlayers.length}]`, entries: bluePlayersList },
  ]);
};

export const addTeamsGameFeed = async (
  channel: TextChannel,
  messageId?: string
): Promise<void> => {
  const game = CurrentGameManager.getCurrentGame();
  const token = game.getLifecycleToken();
  gameFeed.addFeedMessage(
    channel,
    "teamsGameFeed",
    async () => {
      if (game.getLifecycleToken() !== token) return null;
      const embed = await createTeamsGameFeed();
      if (game.getLifecycleToken() !== token) return null;
      return {
        embeds: [embed],
        components: normalGameFeedControls(game, channel, false),
      };
    },
    messageId
  );
};
