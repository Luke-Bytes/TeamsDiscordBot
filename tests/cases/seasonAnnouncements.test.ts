import { Collection } from "discord.js";
import { test } from "../framework/test";
import { assert } from "../framework/assert";
import { prismaClient } from "../../src/database/prismaClient";
import { SeasonService } from "../../src/database/SeasonService";
import { Channels } from "../../src/Channels";

async function withAnnouncements(run: (fixture: any) => Promise<void>) {
  const announcements = prismaClient.seasonAnnouncement as any;
  const originals = [
    "findMany",
    "findFirst",
    "findUnique",
    "upsert",
    "update",
    "delete",
  ].map((key) => {
    const original = announcements[key];
    return () => {
      announcements[key] = original;
    };
  });
  const originalSeasons = prismaClient.season.findMany;
  const originalSeason = prismaClient.season.findUnique;
  const seasons: any[] = [];
  const originalChannel = Channels.announcements;
  const blocks: any[] = [];
  const messages = new Collection<string, any>();
  const sent: any[] = [];
  let failDeliveryRecord = false;
  try {
    announcements.findMany = async () =>
      blocks.filter((block) => block.state === "PENDING");
    announcements.findFirst = async ({ where }: any) =>
      blocks.find(
        (block) =>
          block.discordMessageId === where.discordMessageId &&
          block.id !== where.id.not
      ) ?? null;
    announcements.findUnique = async ({ where }: any) => {
      const key = where.seasonId_kind_blockIndex;
      return (
        blocks.find(
          (block) =>
            block.seasonId === key.seasonId &&
            block.kind === key.kind &&
            block.blockIndex === key.blockIndex
        ) ?? null
      );
    };
    announcements.upsert = async ({ create, where }: any) => {
      const existing = await announcements.findUnique({ where });
      if (existing) return existing;
      const block = {
        id: `block-${blocks.length}`,
        state: "PENDING",
        createdAt: new Date("2026-01-01"),
        ...create,
      };
      blocks.push(block);
      return block;
    };
    announcements.update = async ({ where, data }: any) => {
      if (data.state === "DELIVERED" && failDeliveryRecord) {
        failDeliveryRecord = false;
        throw new Error(
          "simulated database failure after Discord accepted the message"
        );
      }
      const block = blocks.find((entry) => entry.id === where.id);
      Object.assign(block, data);
      return block;
    };
    announcements.delete = async ({ where }: any) => {
      const index = blocks.findIndex((block) => block.id === where.id);
      return blocks.splice(index, 1)[0];
    };
    (prismaClient.season as any).findMany = async () => seasons;
    (prismaClient.season as any).findUnique = async ({ where }: any) =>
      seasons.find((season) => season.id === where.id) ?? null;
    Channels.announcements = {
      client: { user: { id: "bot" } },
      messages: {
        fetch: async (query: any) =>
          typeof query === "string" ? messages.get(query) : messages,
      },
      send: async (payload: any) => {
        sent.push(payload);
        const message = {
          id: `message-${sent.length}`,
          content: payload.content,
          author: { id: "bot" },
          createdTimestamp: Date.now(),
        };
        messages.set(message.id, message);
        return message;
      },
    } as any;
    await run({
      blocks,
      seasons,
      messages,
      sent,
      failNextDeliveryRecord: () => {
        failDeliveryRecord = true;
      },
    });
  } finally {
    originals.forEach((restore) => restore());
    prismaClient.season.findMany = originalSeasons;
    prismaClient.season.findUnique = originalSeason;
    Channels.announcements = originalChannel;
  }
}

test("season announcements keep tracking out of visible content, including legacy queued blocks", async () => {
  await withAnnouncements(async ({ blocks, sent }) => {
    await (SeasonService as any).queueBlocks("season-6", "RECAP", [
      "## Season 6 Recap\n\n12 games",
    ]);
    assert(
      !blocks[0].content.includes("〔season:"),
      "New queued content has no marker prefix"
    );
    blocks[0].content = `${blocks[0].marker}\n${blocks[0].content}`;
    await SeasonService.deliverPendingAnnouncements();
    assert(
      sent.length === 1 && sent[0].content === "## Season 6 Recap\n\n12 games",
      "Legacy queued prefixes are stripped before sending"
    );
    assert(
      sent[0].nonce.length <= 25 && sent[0].enforceNonce,
      "Retries use an internal Discord nonce"
    );
    assert(
      blocks[0].discordMessageId === "message-1" &&
        blocks[0].state === "DELIVERED",
      "Delivery remains recorded"
    );
  });
});

test("season announcement retry recognises a clean message after its database acknowledgement fails", async () => {
  await withAnnouncements(async ({ blocks, sent, failNextDeliveryRecord }) => {
    await (SeasonService as any).queueBlocks("season-6", "RECAP", [
      "## Season 6 Recap",
    ]);
    failNextDeliveryRecord();
    await SeasonService.deliverPendingAnnouncements();
    assert(
      blocks[0].state === "PENDING",
      "Failed acknowledgement leaves a retry pending"
    );
    await SeasonService.deliverPendingAnnouncements();
    assert(
      sent.length === 1 && blocks[0].state === "DELIVERED",
      "Retry recovers the original message without posting twice"
    );
  });
});

test("season announcement recovery accepts old markers and ignores other authors or older identical content", async () => {
  await withAnnouncements(async ({ blocks, messages, sent }) => {
    await (SeasonService as any).queueBlocks("season-6", "RECAP", ["Recap"]);
    messages.set("old", {
      id: "old",
      author: { id: "bot" },
      content: `${blocks[0].marker}\nRecap`,
      createdTimestamp: Date.now(),
    });
    await SeasonService.deliverPendingAnnouncements();
    assert(
      sent.length === 0 && blocks[0].discordMessageId === "old",
      "Already published legacy message is recognised"
    );
    await (SeasonService as any).queueBlocks("season-7", "RECAP", [
      "New recap",
    ]);
    messages.set("user", {
      id: "user",
      author: { id: "user" },
      content: "New recap",
      createdTimestamp: Date.now(),
    });
    messages.set("earlier", {
      id: "earlier",
      author: { id: "bot" },
      content: "New recap",
      createdTimestamp: 0,
    });
    await SeasonService.deliverPendingAnnouncements();
    assert(
      sent.length === 1 && blocks[1].discordMessageId === "message-1",
      "Unrelated messages do not suppress delivery"
    );
  });
});

test("pending successor announcement uses current Ranked settings, not stale Relaxed text", async () => {
  await withAnnouncements(
    async ({ blocks, seasons, sent, failNextDeliveryRecord }) => {
      seasons.push(
        {
          id: "previous",
          number: 6,
          lifecycleState: "CLOSED",
          successorSeasonId: "current",
          recapProcessedAt: new Date(),
          titlesProcessedAt: new Date(),
        },
        {
          id: "current",
          number: 7,
          isActive: true,
          type: "RANKED",
          gameLimit: 20,
          monthLimit: 2,
        }
      );
      await (SeasonService as any).queueBlocks("previous", "NEW_SEASON", [
        "🌱 **Season 7 is now live — Relaxed!**\nThe season ends after 10 games or 1 calendar month(s), whichever comes first.",
      ]);
      failNextDeliveryRecord();
      await SeasonService.deliverPendingAnnouncements();
      assert(
        sent.length === 1 &&
          sent[0].content.includes("Ranked!") &&
          sent[0].content.includes("20 games"),
        "Current type and limits rendered"
      );
      assert(
        blocks[0].content === sent[0].content && blocks[0].state === "PENDING",
        "Exact sent text persisted before acknowledgement"
      );
      await SeasonService.deliverPendingAnnouncements();
      assert(
        sent.length === 1 && blocks[0].state === "DELIVERED",
        "Refreshed announcement retries without duplication"
      );
    }
  );
});

test("bootstrap and successor have distinct queue keys and obsolete pending starts are not published", async () => {
  await withAnnouncements(async ({ blocks, seasons, sent }) => {
    const owner = {
      id: "bootstrap",
      number: 6,
      isActive: false,
      lifecycleState: "CLOSED",
      successorSeasonId: "current",
      recapProcessedAt: new Date(),
      titlesProcessedAt: new Date(),
    };
    seasons.push(owner, {
      id: "current",
      number: 7,
      isActive: true,
      type: "RELAXED",
      gameLimit: 10,
    });
    const service = SeasonService as any;
    await service.queueBlocks(owner.id, "NEW_SEASON", [
      "🌱 **Season 6 is now live — Ranked!**",
    ]);
    const queueSuccessor = () =>
      service.queueBlocks(
        owner.id,
        "NEW_SEASON",
        ["🌱 **Season 7 is now live — Relaxed!**"],
        undefined,
        6
      );
    await queueSuccessor();
    await queueSuccessor();
    assert(
      blocks.length === 2,
      "Distinct bootstrap and successor; repeated closure does not duplicate"
    );
    await SeasonService.deliverPendingAnnouncements();
    assert(
      sent.length === 1 && sent[0].content.includes("Season 7"),
      "Only active season announced"
    );
    await queueSuccessor();
    await SeasonService.deliverPendingAnnouncements();
    assert(
      sent.length === 1 && blocks.length === 1,
      "Recovery keeps alternate successor key after obsolete bootstrap removed"
    );
  });
});

test("identical season announcement blocks each get their own message", async () => {
  await withAnnouncements(async ({ blocks, sent }) => {
    await (SeasonService as any).queueBlocks("season-6", "TITLES", [
      "No new titles",
    ]);
    await (SeasonService as any).queueBlocks("season-7", "TITLES", [
      "No new titles",
    ]);
    await SeasonService.deliverPendingAnnouncements();
    assert(
      sent.length === 2 && sent[0].nonce !== sent[1].nonce,
      "Identical content from different seasons is not mistaken for a retry"
    );
    assert(
      blocks.every((block: any) => block.state === "DELIVERED"),
      "Both announcements are delivered"
    );
  });
});
