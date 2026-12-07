import WrappedCommand from "../../src/commands/WrappedCommand";
import { prismaClient } from "../../src/database/prismaClient";
import { PrismaUtils } from "../../src/util/PrismaUtils";
import { assert, assertEqual } from "../framework/assert";
import { Team } from "@prisma/client";
import sharp from "sharp";
import { createChatInputInteraction } from "../framework/mocks";
import { test } from "../framework/test";

test("WrappedCommand defaults to the previous completed season", async () => {
  const originalFindPlayer = PrismaUtils.findPlayer;
  const originalSeason = (prismaClient as any).season;
  const seenSeasonNumbers: number[] = [];

  (PrismaUtils as any).findPlayer = async () => ({ id: "P1" });
  (prismaClient as any).season = {
    findFirst: async () => ({ id: "S7", number: 7, isActive: true }),
    findUnique: async ({ where }: any) => {
      seenSeasonNumbers.push(where.number);
      return null;
    },
  };

  try {
    const interaction = createChatInputInteraction("U1");
    await new WrappedCommand().execute(interaction);

    assert(seenSeasonNumbers[0] === 6, "Defaults to active season minus one");
    const reply = interaction.replies.find((r) => r.type === "editReply");
    assert(
      reply?.payload === "Season #6 not found.",
      "Reports the default completed season"
    );
  } finally {
    (PrismaUtils as any).findPlayer = originalFindPlayer;
    (prismaClient as any).season = originalSeason;
  }
});

test("WrappedCommand rejects the active season", async () => {
  const originalFindPlayer = PrismaUtils.findPlayer;
  const originalSeason = (prismaClient as any).season;
  let lookedUpSeason = false;

  (PrismaUtils as any).findPlayer = async () => ({ id: "P1" });
  (prismaClient as any).season = {
    findFirst: async () => ({ id: "S7", number: 7, isActive: true }),
    findUnique: async () => {
      lookedUpSeason = true;
      return null;
    },
  };

  try {
    const interaction = createChatInputInteraction("U1", {
      integers: { season: 7 },
    });
    await new WrappedCommand().execute(interaction);

    assert(!lookedUpSeason, "Does not load recap data for active season");
    const reply = interaction.replies.find((r) => r.type === "editReply");
    assert(
      reply?.payload ===
        "Season 7 is still active. Wrapped is only available for completed seasons.",
      "Explains that wrapped only supports completed seasons"
    );
  } finally {
    (PrismaUtils as any).findPlayer = originalFindPlayer;
    (prismaClient as any).season = originalSeason;
  }
});

const uuid = "1234567890abcdef1234567890abcdef";
const avatar = "https://example.invalid/avatar.png";

async function withWrappedCommand(
  fetcher: typeof fetch,
  run: (
    command: WrappedCommand,
    makeInteraction: (
      season?: number
    ) => ReturnType<typeof createChatInputInteraction>,
    controls: { loads: number; closed: boolean; registered: boolean }
  ) => Promise<void>
) {
  const original = {
    player: PrismaUtils.findPlayer,
    season: prismaClient.season,
    game: prismaClient.game,
    stats: prismaClient.playerStats,
    history: prismaClient.eloHistory,
    fetch: globalThis.fetch,
  };
  const controls = { loads: 0, closed: true, registered: true };
  const participants = [
    {
      playerId: "P1",
      ignUsed: "OldIGN",
      team: Team.RED,
      mvp: true,
      captain: false,
    },
    {
      playerId: "P2",
      ignUsed: "Buddy",
      team: Team.BLUE,
      mvp: false,
      captain: false,
    },
  ];
  try {
    PrismaUtils.findPlayer = async () =>
      controls.registered
        ? ({
            id: "P1",
            latestIGN: "Latest_IGN",
            primaryMinecraftAccount: uuid,
          } as any)
        : null;
    (prismaClient as any).season = {
      findFirst: async () => ({ id: "S7", number: 7, isActive: true }),
      findUnique: async ({ where }: any) => {
        if (where.number !== 5 && where.number !== 6) return null;
        if (where.isActive === false) {
          assert(
            where.OR.some((v: any) => v.lifecycleState?.isSet === false),
            "Legacy missing lifecycle state is explicitly supported"
          );
          assert(
            where.OR.some((v: any) => v.lifecycleState === "CLOSED"),
            "Modern closure is required"
          );
          if (!controls.closed) return null;
        }
        return { id: "S" + where.number, type: "RANKED" };
      },
    };
    (prismaClient as any).game = {
      findMany: async () => {
        controls.loads++;
        return Array.from({ length: 3 }, (_, i) => ({
          id: "G" + i,
          finished: true,
          startTime: new Date(Date.UTC(2026, 1, i + 1, 19)),
          endTime: new Date(Date.UTC(2026, 1, i + 1, 20)),
          winner: Team.RED,
          type: "RANDOMISED",
          settings: { map: "DUELSTAL", modifiers: [] },
          eloRated: false,
          gameParticipations: participants,
        }));
      },
    };
    (prismaClient as any).playerStats = {
      findMany: async () => [
        {
          playerId: "P1",
          elo: 1000,
          wins: 3,
          losses: 0,
          player: { id: "P1", latestIGN: "Latest_IGN" },
        },
        {
          playerId: "P2",
          elo: 1000,
          wins: 0,
          losses: 3,
          player: { id: "P2", latestIGN: "Buddy" },
        },
      ],
    };
    (prismaClient as any).eloHistory = { findMany: async () => [] };
    globalThis.fetch = fetcher;
    const makeInteraction = (season?: number) => {
      const interaction = createChatInputInteraction("U1", {
        integers: { season: season ?? null },
      });
      Object.assign(interaction.user, { displayAvatarURL: () => avatar });
      return interaction;
    };
    await run(new WrappedCommand(), makeInteraction, controls);
  } finally {
    PrismaUtils.findPlayer = original.player;
    (prismaClient as any).season = original.season;
    (prismaClient as any).game = original.game;
    (prismaClient as any).playerStats = original.stats;
    (prismaClient as any).eloHistory = original.history;
    globalThis.fetch = original.fetch;
  }
}

test("WrappedCommand renders a Minecraft head, current IGN and bounded owner-only navigation", async () => {
  const png = await sharp({
    create: { width: 8, height: 8, channels: 3, background: "#ffffff" },
  })
    .png()
    .toBuffer();
  await withWrappedCommand(
    async (input) => {
      assert(
        String(input).includes(uuid),
        "Uses the existing linked UUID head utility"
      );
      return new Response(new Uint8Array(png));
    },
    async (command, make, controls) => {
      const interaction = make(5);
      await command.execute(interaction);
      const payload = interaction.replies.find(
        (r) => r.type === "editReply"
      )!.payload;
      const embed = payload.embeds[0].toJSON();
      assert(
        embed.title.includes("Season 5 Wrapped") &&
          embed.title.includes("Latest\\_IGN"),
        "Explicit completed season and latest IGN"
      );
      assert(!embed.title.includes("OldIGN"), "Old IGN is not displayed");
      assertEqual(
        embed.thumbnail.url,
        "attachment://minecraft-head.png",
        "Head thumbnail attached"
      );
      assertEqual(payload.files.length, 1, "One attachment");
      assertEqual(payload.allowedMentions.parse.length, 0, "Mentions disabled");
      const buttons = payload.components[0].toJSON().components;
      assert(buttons.length <= 5, "One bounded Discord button row");
      assert(buttons[0].disabled, "Overview is initially selected");
      const customId = buttons[1].custom_id;
      const makeButton = (owner: string) => {
        const replies: any[] = [],
          updates: any[] = [];
        const button = {
          customId,
          user: { id: owner },
          reply: async (p: any) => {
            replies.push(p);
          },
          update: async (p: any) => {
            updates.push(p);
          },
        };
        return { button: button as any, replies, updates };
      };
      const other = makeButton("U2");
      await command.handleButtonPress(other.button);
      assert(
        other.replies[0].content.includes("original requester") &&
          other.updates.length === 0,
        "Other readers cannot replace a recap"
      );
      const own = makeButton("U1");
      await command.handleButtonPress(own.button);
      assertEqual(own.updates.length, 1, "Owner can navigate");
      assert(
        own.updates[0].embeds[0].toJSON().title.endsWith(buttons[1].label),
        "Correct details page"
      );
      assertEqual(
        own.updates[0].embeds[0].toJSON().thumbnail.url,
        embed.thumbnail.url,
        "Attachment thumbnail retained"
      );
      assertEqual(
        controls.loads,
        1,
        "Navigation uses the original snapshot without queries"
      );
      const now = Date.now;
      try {
        Date.now = () => now() + 11 * 60 * 1000;
        const expired = makeButton("U1");
        await command.handleButtonPress(expired.button);
        assert(
          expired.replies[0].content.includes("expired") &&
            expired.updates.length === 0,
          "Expired pages fail gracefully"
        );
      } finally {
        Date.now = now;
      }
      const restarted = makeButton("U1");
      await new WrappedCommand().handleButtonPress(restarted.button);
      assert(
        restarted.replies[0].content.includes("expired"),
        "Restarted process has no stale session"
      );
    }
  );
});

test("WrappedCommand falls back to avatar and rejects incomplete, future and unregistered recaps", async () => {
  await withWrappedCommand(
    async () => new Response(null, { status: 404 }),
    async (command, make, controls) => {
      const valid = make();
      await command.execute(valid);
      const payload = valid.replies.find(
        (r) => r.type === "editReply"
      )!.payload;
      assertEqual(
        payload.embeds[0].toJSON().thumbnail.url,
        avatar,
        "Failed head falls back to Discord avatar"
      );
      assert(!payload.files, "No invalid head attachment");
      controls.closed = false;
      const closing = make(5);
      await command.execute(closing);
      assert(
        closing.replies[0].payload.includes("not completed"),
        "Rejects incomplete season even if numbered earlier"
      );
      const future = make(8);
      await command.execute(future);
      assert(
        future.replies[0].payload.includes("has not happened yet"),
        "Future season rejection is accurate"
      );
      controls.registered = false;
      const unregistered = make();
      await command.execute(unregistered);
      assert(
        unregistered.replies[0].payload.includes("Player not found"),
        "Unregistered players get existing guidance"
      );
      assertEqual(
        controls.loads,
        1,
        "Rejected requests do not load season games"
      );
    }
  );
});
