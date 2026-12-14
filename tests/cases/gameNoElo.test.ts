import { test } from "../framework/test";
import { assert } from "../framework/assert";
import {
  createChatInputInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import GameCommand from "../../src/commands/GameCommand";
import TeamCommand from "../../src/commands/TeamCommand";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import { PermissionsUtil } from "../../src/util/PermissionsUtil";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import { ConfigManager } from "../../src/ConfigManager";
import { PlayerInstance } from "../../src/database/PlayerInstance";

// The complete rating-notice matrix lives in gameLifecycleTransitions;
// durable unrated stats/history assertions live in matchPersistenceAtomic.
// Here exercise the actual slash adapter, including its lifecycle guard.
test("/game start preserves the attendance-based rating decision", async () => {
  const game = CurrentGameManager.getCurrentGame();
  const originalAuth = PermissionsUtil.isUserAuthorised;
  const originalSend = DiscordUtil.sendMessage;
  const originalMove = DiscordUtil.moveToVC;
  const originalAssign = DiscordUtil.assignRole;
  const oldTeam = TeamCommand.instance;
  new TeamCommand();
  const sent: Array<{ channel: string; content: unknown }> = [];
  PermissionsUtil.isUserAuthorised = async () => true;
  DiscordUtil.sendMessage = (async (channel: string, content: unknown) => {
    sent.push({ channel, content });
  }) as typeof DiscordUtil.sendMessage;
  DiscordUtil.moveToVC = async () => "moved";
  DiscordUtil.assignRole = (async () => {}) as typeof DiscordUtil.assignRole;

  try {
    for (const count of [16, 20]) {
      game.reset();
      game.announced = true;
      game.changeHowTeamsDecided("RANDOMISED");
      sent.length = 0;
      const guild = new FakeGuild();
      const organiser = guild.addMember(
        new FakeGuildMember("organiser", [
          ConfigManager.getConfig().roles.organiserRole,
        ])
      );
      for (let i = 0; i < count; i++) {
        const id = String(1000 + i);
        guild.addMember(new FakeGuildMember(id));
        game.teams[i % 2 ? "RED" : "BLUE"].push({
          discordSnowflake: id,
          ignUsed: "Player_" + i,
          elo: 1000,
          captain: false,
          playerId: "db-" + id,
        } as PlayerInstance);
      }
      const interaction = createChatInputInteraction(organiser.id, {
        guild: guild as unknown as NonNullable<
          Parameters<typeof createChatInputInteraction>[1]
        >["guild"],
        member: organiser,
        subcommand: "start",
      });
      await new GameCommand().execute(interaction);
      assert(game.getGameStartStatus() === "started", "Slash start completes");
      assert(game.noElo === (count === 16), "Correct effective rating status");
      const notices = sent.filter((entry) =>
        String(entry.content).includes("Not enough players for Elo")
      );
      assert(
        notices.length === (count === 16 ? 3 : 0) &&
          (count !== 16 ||
            ["gameFeed", "redTeamChat", "blueTeamChat"].every((channel) =>
              notices.some((notice) => notice.channel === channel)
            )),
        "Rating notice reaches all three channels only below threshold"
      );
    }
  } finally {
    PermissionsUtil.isUserAuthorised = originalAuth;
    DiscordUtil.sendMessage = originalSend;
    DiscordUtil.moveToVC = originalMove;
    DiscordUtil.assignRole = originalAssign;
    TeamCommand.instance = oldTeam;
    game.reset();
  }
});
