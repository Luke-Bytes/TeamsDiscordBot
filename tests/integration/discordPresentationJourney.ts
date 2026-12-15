import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { ChannelType, ComponentType, type TextChannel } from "discord.js";
import type { EventSignup, StandaloneEvent } from "@prisma/client";
import { ConfigManager } from "../../src/ConfigManager";
import AnnouncementCommand from "../../src/commands/AnnouncementCommand";
import { GameInstance } from "../../src/database/GameInstance";
import { addRegisteredPlayersFeed } from "../../src/logic/gameFeed/RegisteredGameFeed";
import { addTeamsGameFeed } from "../../src/logic/gameFeed/TeamsGameFeed";
import { gameFeed } from "../../src/logic/gameFeed/GameFeed";
import { LeaderBoardFeed } from "../../src/logic/gameFeed/LeaderBoardFeed";
import { VcInteractionPanel } from "../../src/commands/VcInteractionPanel";
import { TempVoiceChannelManager } from "../../src/logic/TempVoiceChannelManager";
import {
  eventExportCsv,
  eventResponseGrid,
  eventStatsEmbed,
} from "../../src/commands/EventPresentation";
import { managementSelect } from "../../src/commands/EventManagementPresentation";
import {
  emptyTierListImageRows,
  renderTierListSnapshot,
} from "../../src/logic/tierList/TierListImageRenderer";
import { prismaClient as db } from "../../src/database/prismaClient";
import { PlayerNavigation } from "../../src/commands/PlayerNavigation";
import StatsCommand from "../../src/commands/StatsCommand";
import HistoryCommand from "../../src/commands/HistoryCommand";
import LeaderboardsCommand from "../../src/commands/LeaderboardsCommand";
import ProfileEditCommand from "../../src/commands/ProfileEditCommand";
import TitlesCommand from "../../src/commands/TitlesCommand";
import WrappedCommand from "../../src/commands/WrappedCommand";
import SeasonCommand from "../../src/commands/SeasonCommand";
import { summaryEmbeds } from "../../src/util/DiscordPresentation";
import { isUnknownMessage } from "../../src/util/DiscordFailures";
import { DiscordResources } from "./discordResources";
import type { LiveCase } from "./discordGameJourney";

function syntheticResponses(event: StandaloneEvent): EventSignup[] {
  const now = new Date();
  return Array.from({ length: 26 }, (_, i) => ({
    id: randomUUID(),
    eventId: event.id,
    discordUserId: "synthetic-" + i,
    minecraftUUID: randomUUID().replace(/-/g, ""),
    minecraftUsername: "Synthetic" + i,
    answers: { "test-answer": "Synthetic answer ".repeat(45) },
    acceptedFormRevision: event.formRevision,
    acceptedTermsAt: now,
    status: "CONFIRMED",
    queuedAt: now,
    confirmedAt: now,
    withdrawnAt: null,
    roleSyncPending: false,
    roleSyncToken: null,
    draftDisclosureVersion: null,
    teamRoleSyncToken: null,
    promotionPending: false,
    promotionToken: null,
    promotionNotifiedAt: null,
    createdAt: now,
    updatedAt: now,
  }));
}

export async function discordPresentationJourney(
  resources: DiscordResources,
  event: StandaloneEvent,
  text: TextChannel,
  categoryId: string,
  run: LiveCase
) {
  const guild = resources.guild;
  const actor = guild.client.user!.id;
  const config = ConfigManager.getConfig();
  const game = GameInstance.getInstance();
  let feedId!: string;
  await run("Normal Friendly War production announcement", async () => {
    game.startTime = new Date(Date.now() + 3600000);
    game.isDoubleElo = true;
    // Exercise the actual command renderer without manufacturing an interaction.
    const originalRegistration = config.channels.registration;
    const payload = (() => {
      config.channels.registration = text.id;
      try {
        return new AnnouncementCommand()["createGameAnnouncementEmbed"](
          false,
          "Synthetic organiser"
        );
      } finally {
        // A team-owned channel must not remain a configured reserved channel.
        config.channels.registration = originalRegistration;
      }
    })();
    const message = await resources.send(text, { embeds: payload.embeds });
    assert(message.embeds[0].title?.includes("FRIENDLY WAR ANNOUNCEMENT"));
    assert(message.embeds[0].description?.includes("Double Elo"));
    assert(message.embeds[0].description?.includes(text.id));
    assert(message.embeds[0].footer?.text.includes("Synthetic organiser"));
  });

  await run("Production game feed lifecycle controls and removal", async () => {
    game.announced = true;
    const findFeed = async (title: string) => {
      const found = (await text.messages.fetch({ limit: 50 })).find(
        (m) => m.author.id === actor && m.embeds[0]?.title?.startsWith(title)
      );
      assert(found);
      resources.trackMessage(found);
      return found;
    };
    const startOnce = async () => {
      try {
        await gameFeed.startFeed(text);
      } finally {
        gameFeed.stopFeed(text);
      }
    };
    await addRegisteredPlayersFeed(text);
    await addTeamsGameFeed(text);
    await startOnce();
    const registration = await findFeed("Registered Players");
    const teams = await findFeed("Current Teams");
    feedId = registration.id;
    for (const message of [registration, teams]) {
      const control = message.components[0].components[0];
      assert(control.type === ComponentType.Button);
      assert.equal(control.label, "Game Status & Actions");
      assert.equal(
        control.customId,
        "ux:fw:manage:" + game.getLifecycleToken()
      );
    }
    game.announced = false;
    await addRegisteredPlayersFeed(text, feedId);
    await startOnce();
    const updated = await text.messages.fetch({ message: feedId, force: true });
    assert.equal(updated.components.length, 0);
    await resources.deleteMessage(updated);
    await assert.rejects(
      text.messages.fetch({ message: feedId, force: true }),
      isUnknownMessage
    );
    await addRegisteredPlayersFeed(text, feedId);
    await startOnce();
    const replacement = await findFeed("Registered Players");
    assert.notEqual(replacement.id, feedId);
    assert.equal(replacement.components.length, 0);
  });

  await run("Production native user select payload", async () => {
    const voice = resources.ledger
      .entries()
      .find((r) => r.kind === "voice" && r.parentId === categoryId);
    assert(voice);
    const channel = await guild.channels.fetch(voice.id, { force: true });
    assert(channel?.type === ChannelType.GuildVoice);
    const panel = new VcInteractionPanel(new TempVoiceChannelManager());
    const payload = await panel.payload(
      { userId: actor, guildId: guild.id, channelId: text.id },
      guild,
      {
        guildId: guild.id,
        ownerId: actor,
        channelId: voice.id,
        categoryId,
        name: channel.name,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
        locked: true,
        invitedUserIds: [],
      }
    );
    const message = await resources.send(text, {
      embeds: payload.embeds,
      components: payload.components,
    });
    assert.equal(message.embeds[0].title, "Your temporary voice channel");
    const selectors = message.components
      .flatMap((r) => r.components)
      .filter((c) => c.type === ComponentType.UserSelect);
    assert.equal(selectors.length, 2);
    assert(selectors.some((c) => c.customId.startsWith("ux:vc:invite:")));
    assert(selectors.some((c) => c.customId.startsWith("ux:vc:remove:")));
    assert(selectors.every((c) => c.maxValues === 10 && c.minValues === 1));
  });

  await run(
    "Boundary string select and paginated organiser report",
    async () => {
      const rows = syntheticResponses(event);
      const token = randomBytes(12).toString("hex");
      const options = Array.from({ length: 25 }, (_, i) => ({
        label: "Synthetic choice " + i,
        value: "choice-" + i,
      }));
      const first = await resources.send(text, {
        embeds: [eventResponseGrid(event, rows, 1, 1)],
        components: [
          managementSelect(token, "event", "Choose a synthetic event", options),
        ],
      });
      assert.equal(first.embeds[0].fields.length, 6);
      assert(first.embeds[0].footer?.text.includes("Page 1/5"));
      const menu = first.components[0].components[0];
      assert(menu.type === ComponentType.StringSelect);
      assert.equal(menu.customId, "ux:ev:event:" + token);
      assert.deepEqual(
        menu.options.map((o) => o.value),
        options.map((o) => o.value)
      );
      assert(
        first.embeds[0].fields.every((f) => f.value.includes("truncated"))
      );
      await first.edit({
        embeds: [eventResponseGrid(event, rows, 1, 5)],
        components: [],
      });
      const last = await text.messages.fetch({
        message: first.id,
        force: true,
      });
      assert.equal(last.embeds[0].fields.length, 2);
      assert(last.embeds[0].footer?.text.includes("Page 5/5"));
      assert.equal(last.components.length, 0);
      const stats = await resources.send(text, {
        embeds: [eventStatsEmbed(event, rows)],
      });
      assert(
        stats.embeds[0].fields.some(
          (f) => f.name === "Total entries" && f.value === "26"
        )
      );
      const csv = Buffer.from(eventExportCsv(event, rows, []));
      const exported = await resources.send(text, {
        files: [{ attachment: csv, name: "synthetic-responses.csv" }],
      });
      assert.equal(
        exported.attachments.first()?.name,
        "synthetic-responses.csv"
      );
      assert.equal(exported.attachments.first()?.size, csv.length);
    }
  );

  await run("Large production summary pages", async () => {
    const source = Array.from(
      { length: 150 },
      (_, i) => "Synthetic report row " + i + " " + "A".repeat(30)
    ).join("\n");
    const pages = summaryEmbeds("Synthetic report", source);
    assert(pages.length > 1);
    const fetched = [];
    for (const page of pages) {
      const message = await resources.send(text, { embeds: [page] });
      fetched.push(message.embeds[0].description);
      assert(message.embeds[0].footer?.text.includes("Page"));
    }
    assert.equal(fetched.join("\n"), source);
  });

  await run(
    "Player information panel and real player statistics feed",
    async () => {
      const player = await db.player.create({
        data: {
          discordSnowflake: "synthetic-profile",
          latestIGN: "SyntheticPlayer",
          minecraftAccounts: [],
        },
      });
      const season = await db.season.create({
        data: { number: 1, startDate: new Date(), type: "RANKED" },
      });
      await db.playerStats.create({
        data: {
          playerId: player.id,
          seasonId: season.id,
          elo: 1234,
          wins: 4,
          losses: 2,
        },
      });
      const navigation = new PlayerNavigation(
        new StatsCommand(),
        new HistoryCommand(),
        new LeaderboardsCommand(),
        new ProfileEditCommand(),
        new TitlesCommand(),
        new WrappedCommand(),
        new SeasonCommand()
      );
      const panel = await navigation["panel"](
        randomBytes(12).toString("hex"),
        {
          playerId: player.id,
          discordId: player.discordSnowflake,
          season: 1,
          page: 0,
          busy: false,
        },
        player,
        "synthetic-viewer"
      );
      const profile = await resources.send(text, panel);
      assert(profile.embeds[0].description?.includes("SyntheticPlayer"));
      const controls = profile.components.flatMap((r) => r.components);
      assert(
        controls.some(
          (c) => c.type === ComponentType.Button && c.label === "Statistics"
        )
      );
      assert(
        controls.some(
          (c) =>
            c.type === ComponentType.StringSelect && c.options[0].value === "1"
        )
      );
      const stats = await resources.send(text, {
        embeds: [await new LeaderBoardFeed().generateEmbed()],
      });
      assert(
        stats.embeds[0].fields.some(
          (f) => f.name.includes("SyntheticPlayer") && f.name.includes("1234")
        )
      );
    }
  );

  await run("Generated PNG attachment from production renderer", async () => {
    const rows = emptyTierListImageRows();
    rows.A.push({ displayName: "SyntheticPlayer" });
    // Deterministic head loader; no Minecraft or image-service request.
    const images = await renderTierListSnapshot(rows, {}, async () => null);
    assert.equal(images.length, 1);
    const png = images[0];
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const message = await resources.send(text, {
      files: [{ attachment: png, name: "synthetic-tier-list.png" }],
    });
    assert.equal(message.attachments.first()?.name, "synthetic-tier-list.png");
    assert.equal(message.attachments.first()?.size, png.length);
  });
}
