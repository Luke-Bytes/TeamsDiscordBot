import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  ComponentType,
  type InteractionEditReplyOptions,
  type TextChannel,
} from "discord.js";
import { ConfigManager } from "../../src/ConfigManager";
import { GameInstance } from "../../src/database/GameInstance";
import AnnouncementCommand from "../../src/commands/AnnouncementCommand";
import { MapVoteManager } from "../../src/logic/MapVoteManager";
import { scenarioDashboard } from "../../src/logic/scenarios/ScenarioDashboard";
import { teamGenerationRow } from "../../src/commands/NormalTeamGeneration";
import { winnerSelectionRow } from "../../src/commands/WinnerCommand";
import { mvpVotingRow } from "../../src/commands/MVPCommand";
import { gameResultRow } from "../../src/commands/NormalGameResultControls";
import { prismaClient as db } from "../../src/database/prismaClient";
import LeaderboardsCommand from "../../src/commands/LeaderboardsCommand";
import StatsCommand from "../../src/commands/StatsCommand";
import SeasonCommand from "../../src/commands/SeasonCommand";
import TitlesCommand from "../../src/commands/TitlesCommand";
import { ModerationPunishmentPanel } from "../../src/commands/ModerationPunishmentPanel";
import { buildModerationReview } from "../../src/logic/ModerationReview";
import {
  addPunishment,
  removePunishment,
  expungePunishment,
} from "../../src/logic/PunishmentOperations";
import { createChatInputInteraction } from "../framework/mocks";
import { DiscordResources } from "./discordResources";
import { sendPanel } from "./discordLifecycleJourney";
import type { LiveCase } from "./discordGameJourney";

export async function discordMorePresentation(
  resources: DiscordResources,
  text: TextChannel,
  run: LiveCase
) {
  const guild = resources.guild;
  const actor = guild.client.user!;
  const owner = { userId: actor.id, guildId: guild.id, channelId: text.id };
  const game = GameInstance.getInstance();
  const config = ConfigManager.getConfig();
  const announcement = new AnnouncementCommand();
  const preview = (isPreview: boolean) => {
    const saved = config.channels.registration;
    config.channels.registration = text.id;
    try {
      return announcement["createGameAnnouncementEmbed"](
        isPreview,
        "Synthetic organiser",
        "Synthetic host"
      );
    } finally {
      config.channels.registration = saved;
    }
  };
  const field = (
    message: Awaited<ReturnType<DiscordResources["send"]>>,
    name: string
  ) => message.embeds[0].fields.find((f) => f.name.includes(name))?.value;
  const capture = () => {
    const i = createChatInputInteraction(actor.id, { channelId: text.id });
    Object.assign(i.user, { displayAvatarURL: () => actor.displayAvatarURL() });
    Object.assign(i, {
      client: { users: { fetch: async () => null } },
      isButton: () => true,
    });
    return i;
  };
  const captured = async (i: ReturnType<typeof capture>) => {
    const payload: unknown = i.replies.at(-1)?.payload;
    if (typeof payload === "string")
      return resources.send(text, { content: payload });
    assert(payload && typeof payload === "object");
    return sendPanel(resources, text, payload as InteractionEditReplyOptions);
  };
  const refetch = (id: string) =>
    text.messages.fetch({ message: id, force: true });
  game.announced = false;
  game.isDoubleElo = false;

  await run(
    "Friendly War preview map voting modifiers and banned classes",
    async () => {
      game.settings.map = undefined;
      game.mapVoteManager = new MapVoteManager(["ANDORRA1V1", "DREDGE1V1"]);
      game.settings.organiserBannedClasses = ["ARCHER", "SCOUT"];
      game.settings.modifiers = [{ category: "Synthetic", name: "Modifier" }];
      const payload = preview(true);
      const message = await resources.send(text, payload);
      assert(message.embeds[0].title?.includes("[PREVIEW]"));
      assert(field(message, "MAP")?.includes("Map vote"));
      assert(field(message, "MAP")?.includes("Andorra"));
      assert(field(message, "BANNED CLASSES")?.includes("Archer"));
      assert(field(message, "MODIFIERS")?.includes("Synthetic: Modifier"));
      const controls = message.components.flatMap((r) => r.components);
      assert(
        controls.some(
          (c) =>
            c.type === ComponentType.Button &&
            c.customId === "announcement-confirm-noping" &&
            !c.disabled
        )
      );
      await message.edit({
        components: announcement["getEditComponents"](true),
      });
      const stored = await refetch(message.id);
      assert(
        stored.components
          .flatMap((r) => r.components)
          .some(
            (c) =>
              c.type === ComponentType.Button &&
              c.customId === "announcement-confirm-noping" &&
              c.disabled
          )
      );
    }
  );

  await run(
    "Relaxed and explicitly unrated announcements do not advertise Double Elo",
    async () => {
      game.isDoubleElo = true;
      game.isRelaxedSeason = true;
      const relaxed = await resources.send(text, preview(false));
      assert(relaxed.embeds[0].description?.includes("Relaxed season"));
      assert(field(relaxed, "ELO")?.includes("Disabled"));
      assert(!relaxed.embeds[0].description?.includes("Double Elo"));
      game.isRelaxedSeason = false;
      game.organiserNoElo = true;
      const unrated = await resources.send(text, preview(false));
      assert(field(unrated, "ELO")?.includes("Disabled"));
      assert(!unrated.embeds[0].description?.includes("Double Elo"));
      game.organiserNoElo = false;
      game.isDoubleElo = false;
    }
  );

  await run(
    "Configured scenario announcement guidance and lifecycle dashboard",
    async () => {
      game.scenarios.configure("mystery-dungeon");
      const message = await resources.send(text, preview(true));
      assert(field(message, "SCENARIO")?.toLowerCase().includes("mystery"));
      game.scenarios.confirmAnnouncement();
      const panel = await resources.send(text, scenarioDashboard(game));
      assert(panel.content.length > 0);
      assert(
        panel.components
          .flatMap((r) => r.components)
          .some(
            (c) =>
              c.type === ComponentType.Button &&
              c.customId ===
                "fwscpanel:" + game.getLifecycleToken() + ":refresh"
          )
      );
    }
  );

  await run(
    "Team picking method selector and stable winner controls",
    async () => {
      const token = game.getLifecycleToken();
      const message = await resources.send(text, {
        content: "Synthetic team picking",
        components: [teamGenerationRow(game, owner), winnerSelectionRow(token)],
      });
      const menu = message.components[0].components[0];
      assert(menu.type === ComponentType.StringSelect);
      assert.deepEqual(
        menu.options.map((o) => o.value),
        ["snake", "draft", "elo", "balance", "random"]
      );
      assert(
        message.components[1].components.every(
          (c) => c.type === ComponentType.Button && c.customId?.endsWith(token)
        )
      );
    }
  );

  await run(
    "Finished Friendly War MVP and finalisation controls are removed on restart",
    async () => {
      game.reset();
      game.isFinished = true;
      game.gameWinner = "RED";
      const result = gameResultRow(game);
      assert(result);
      const old = game.getLifecycleToken();
      const message = await resources.send(text, {
        content: "Synthetic game result",
        components: [mvpVotingRow(game), result],
      });
      assert(
        message.components
          .flatMap((r) => r.components)
          .every(
            (c) => c.type === ComponentType.Button && c.customId?.endsWith(old)
          )
      );
      game.reset();
      assert.notEqual(game.getLifecycleToken(), old);
      assert.equal(gameResultRow(game), undefined);
      await message.edit({ components: [] });
      assert.equal((await refetch(message.id)).components.length, 0);
    }
  );

  const player = await db.player.findUniqueOrThrow({
    where: { discordSnowflake: "synthetic-profile" },
  });
  const season = await db.season.findUniqueOrThrow({ where: { number: 1 } });

  await run(
    "Normal and detailed statistics with deterministic external head lookup",
    async () => {
      const oldFetch = globalThis.fetch;
      for (const detailed of [false, true]) {
        const i = capture();
        try {
          globalThis.fetch = async () => new Response(null, { status: 404 });
          await new StatsCommand().open(i, player, 1, detailed, true);
        } finally {
          globalThis.fetch = oldFetch;
        }
        const message = await captured(i);
        assert(message.embeds[0].fields.some((f) => f.value.includes("1234")));
        assert(
          message.embeds[0].fields.some(
            (f) => f.name === (detailed ? "MVP Count" : "Win/Loss Record")
          )
        );
      }
    }
  );

  await run(
    "Season information titles and missing-season presentation",
    async () => {
      const info = capture();
      await new SeasonCommand().openView(info, 1);
      assert(
        (await captured(info)).embeds[0].title?.includes("Season 1 Ranked")
      );
      const titles = capture();
      await new TitlesCommand().open(titles);
      assert(
        (await captured(titles)).embeds[0].title?.includes("Available Titles")
      );
      const empty = capture();
      await new SeasonCommand().openView(empty, 99999);
      assert((await captured(empty)).content.includes("not found"));
    }
  );

  await run(
    "Ranked leaderboard pagination with synthetic long and markdown names",
    async () => {
      const players = Array.from({ length: 11 }, (_, i) => ({
        id: randomUUID(),
        discordSnowflake: "synthetic-rank-" + i,
        latestIGN:
          i === 0 ? "**Name_😀**" : "Synthetic" + String(i).padStart(6, "0"),
        minecraftAccounts: [],
      }));
      await db.player.createMany({ data: players });
      await db.playerStats.createMany({
        data: players.map((p, i) => ({
          playerId: p.id,
          seasonId: season.id,
          elo: 2000 - i,
          wins: 10,
          losses: 1,
        })),
      });
      const command = new LeaderboardsCommand();
      const first = await command["generateLeaderboardEmbed"](0, actor.id, 1);
      const message = await resources.send(text, {
        embeds: [first.embed],
        components: [command["generateButtons"](first.page, first.totalPages)],
      });
      assert.equal(message.embeds[0].fields.length, 10);
      assert(message.embeds[0].footer?.text.includes("Page 1/2"));
      const next = await command["generateLeaderboardEmbed"](1, actor.id, 1);
      await message.edit({
        embeds: [next.embed],
        components: [command["generateButtons"](next.page, next.totalPages)],
      });
      const last = await refetch(message.id);
      assert.equal(last.embeds[0].fields.length, 2);
      assert(last.embeds[0].footer?.text.includes("Page 2/2"));
      const buttons = last.components[0].components;
      assert(buttons[0].type === ComponentType.Button && !buttons[0].disabled);
      assert(buttons[1].type === ComponentType.Button && buttons[1].disabled);
    }
  );

  await run("Relaxed activity board has no Elo ranking", async () => {
    const relaxed = await db.season.create({
      data: {
        number: 2,
        startDate: new Date(),
        type: "RELAXED",
        isActive: false,
      },
    });
    await db.playerStats.create({
      data: { playerId: player.id, seasonId: relaxed.id, wins: 3, losses: 2 },
    });
    const command = new LeaderboardsCommand();
    const payload = await command["generateLeaderboardEmbed"](0, actor.id, 2);
    const message = await resources.send(text, {
      embeds: [payload.embed],
      components: [
        command["generateButtons"](payload.page, payload.totalPages),
      ],
    });
    assert(message.embeds[0].title?.includes("Activity Board"));
    assert(message.embeds[0].description?.includes("no Elo ranking"));
    assert(message.embeds[0].fields[0].name.includes("5 games"));
  });

  const moderation = new ModerationPunishmentPanel();
  const record = () =>
    db.playerPunishment.findFirstOrThrow({ where: { playerId: player.id } });
  const token = randomUUID();
  const render = async (page: number) =>
    moderation["render"](
      token,
      {
        kind: "panel",
        target: player,
        messageId: "synthetic",
        record: await record(),
        page,
        busy: false,
      },
      player
    );

  await run(
    "Synthetic moderation evidence and active punishment management",
    async () => {
      const now = new Date();
      const expiry = new Date(now.getTime() + 3600000);
      await db.playerPunishment.create({
        data: {
          playerId: player.id,
          strikeCount: 25,
          reasons: Array.from(
            { length: 25 },
            (_, n) => "Synthetic evidence " + n
          ),
          punishmentDates: Array.from({ length: 25 }, () => now),
          punishmentExpiry: expiry,
        },
      });
      await addPunishment(
        player.id,
        "Synthetic extra @everyone **reason**",
        now,
        expiry
      );
      const state = await record();
      assert.equal(state.strikeCount, 26);
      const review = await resources.send(text, {
        embeds: [buildModerationReview(player, [state], [], [], [], [])],
      });
      assert(review.embeds[0].title?.includes("Moderation review"));
      assert(
        review.embeds[0].fields.some((f) =>
          f.value.includes("26 recorded entries")
        )
      );
      const message = await resources.send(text, await render(0));
      assert(message.embeds[0].description?.includes("Active until"));
      const menu = message.components[1].components[0];
      assert(
        menu.type === ComponentType.StringSelect && menu.options.length === 25
      );
      await message.edit(await render(1));
      const last = await refetch(message.id);
      const lastMenu = last.components[1].components[0];
      assert(
        lastMenu.type === ComponentType.StringSelect &&
          lastMenu.options[0].value === "25"
      );
      assert.equal(lastMenu.options.length, 1);
    }
  );

  await run(
    "Synthetic punishment removal and expungement preserve history and disabled controls",
    async () => {
      assert(await removePunishment(player.id));
      const ended = await record();
      assert.equal(ended.punishmentExpiry, null);
      assert.equal(ended.reasons.length, 26);
      const message = await resources.send(text, await render(1));
      const remove = message.components[0].components[1];
      assert(remove.type === ComponentType.Button && remove.disabled);
      await expungePunishment(ended, 25);
      const after = await record();
      assert.equal(after.reasons.length, 25);
      assert.equal(after.strikeCount, 25);
      await message.edit(await render(0));
      const stored = await refetch(message.id);
      assert.equal(stored.components.length, 2);
      assert(stored.embeds[0].description?.includes("25 history entries"));
    }
  );
}
