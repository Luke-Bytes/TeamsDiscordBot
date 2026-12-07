import { SeasonType } from "@prisma/client";
import sharp from "sharp";
import StatsCommand from "../../src/commands/StatsCommand";
import { Channels } from "../../src/Channels";
import { prismaClient } from "../../src/database/prismaClient";
import { PrismaUtils } from "../../src/util/PrismaUtils";
import { loadMinecraftHead } from "../../src/util/MinecraftHead";
import { escapeText } from "../../src/util/Utils";
import { assert, assertEqual } from "../framework/assert";
import { createChatInputInteraction } from "../framework/mocks";
import { test } from "../framework/test";

const uuid = "1234567890abcdef1234567890abcdef";
const requesterAvatar = "https://example.invalid/requester.png";
const targetAvatar = "https://example.invalid/target.png";

async function statsReply(
  fetcher: typeof fetch,
  detailed: boolean,
  inGuild: boolean,
  latestIGN: string | null = "Latest_Name"
) {
  const original = {
    findPlayer: PrismaUtils.findPlayer,
    season: prismaClient.season,
    stats: prismaClient.playerStats,
    participation: prismaClient.gameParticipation,
    channel: Channels.botCommands,
    fetch: globalThis.fetch,
  };
  try {
    (PrismaUtils as any).findPlayer = async () => ({
      id: "player",
      discordSnowflake: "target",
      minecraftAccounts: ["OldName", "OlderName"],
      primaryMinecraftAccount: uuid,
      latestIGN,
    });
    (prismaClient as any).season = {
      findUnique: async () => ({
        id: "season",
        number: 2,
        type: SeasonType.RANKED,
      }),
    };
    (prismaClient as any).playerStats = {
      findUnique: async () => ({
        elo: 1000,
        wins: 3,
        losses: 2,
        winStreak: 1,
        loseStreak: 0,
        biggestWinStreak: 2,
        biggestLosingStreak: 1,
      }),
      count: async () => 1,
    };
    (prismaClient as any).gameParticipation = {
      count: async () => 0,
      findFirst: async () => null,
    };
    Channels.botCommands = { id: "stats" } as any;
    globalThis.fetch = fetcher;
    const target = {
      tag: "TargetDiscord",
      displayAvatarURL: () => targetAvatar,
    };
    const interaction = createChatInputInteraction("requester", {
      channelId: "stats",
      strings: { player: "target" },
      integers: { season: 2 },
      booleans: { detailed },
      guild: inGuild
        ? ({ members: { fetch: async () => target } } as any)
        : undefined,
    });
    Object.assign(interaction.user, {
      tag: "Requester",
      displayAvatarURL: () => requesterAvatar,
    });
    (interaction as any).client = { users: { fetch: async () => target } };
    await new StatsCommand().execute(interaction);
    const payload = interaction.replies.find(
      (r) => r.type === "editReply"
    )?.payload;
    return { embed: payload.embeds[0].toJSON(), files: payload.files };
  } finally {
    PrismaUtils.findPlayer = original.findPlayer;
    (prismaClient as any).season = original.season;
    (prismaClient as any).playerStats = original.stats;
    (prismaClient as any).gameParticipation = original.participation;
    Channels.botCommands = original.channel;
    globalThis.fetch = original.fetch;
  }
}

test("/stats displays only the latest IGN and attaches the Minecraft head in both views", async () => {
  const png = await sharp({
    create: { width: 8, height: 8, channels: 3, background: "#ffffff" },
  })
    .png()
    .toBuffer();
  for (const detailed of [false, true]) {
    const { embed, files } = await statsReply(
      async (input) => {
        assert(String(input).includes(uuid), "Uses linked Minecraft UUID");
        return new Response(new Uint8Array(png));
      },
      detailed,
      true
    );
    assertEqual(
      embed.fields.find((f: any) => f.name === "Player").value,
      escapeText("Latest_Name"),
      "Latest IGN only"
    );
    assertEqual(
      embed.thumbnail.url,
      "attachment://minecraft-head.png",
      "Minecraft thumbnail"
    );
    assertEqual(
      files[0].name,
      "minecraft-head.png",
      "Attached image matches thumbnail"
    );
    const metadata = await sharp(files[0].attachment).metadata();
    assertEqual(metadata.width, 128, "Head resized");
    assertEqual(
      embed.footer.icon_url,
      requesterAvatar,
      "Requester footer unchanged"
    );
  }
});

test("/stats falls back to the target Discord avatar on HTTP or image failures", async () => {
  for (const inGuild of [true, false]) {
    const { embed, files } = await statsReply(
      async () =>
        inGuild
          ? new Response(null, { status: 503 })
          : new Response("not an image"),
      inGuild,
      inGuild
    );
    assertEqual(
      embed.fields.find((f: any) => f.name === "Player").value,
      escapeText("Latest_Name"),
      "No Discord tag or old names"
    );
    assertEqual(embed.thumbnail.url, targetAvatar, "Target Discord fallback");
    assertEqual(
      embed.footer.icon_url,
      requesterAvatar,
      "Requester footer unchanged"
    );
    assert(!files, "No failed head attachment");
  }
});

test("/stats uses an unknown-player label rather than exposing previous names when latest IGN is missing", async () => {
  const { embed } = await statsReply(
    async () => new Response(null, { status: 404 }),
    false,
    false,
    null
  );
  assertEqual(
    embed.fields.find((f: any) => f.name === "Player").value,
    "Unknown player",
    "No historical name fallback"
  );
});

test("Minecraft head loading times out and aborts even when the response never resolves", async () => {
  let signal: AbortSignal | undefined;
  const result = await loadMinecraftHead(
    uuid,
    128,
    "https://example.invalid/{identifier}/{size}.png",
    async (_input, init) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    },
    10
  );
  assertEqual(result, null, "Timed-out head is unavailable");
  assert(signal?.aborted, "Timed-out request is aborted");
});
