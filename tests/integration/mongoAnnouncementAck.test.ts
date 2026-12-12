import type { SeasonAnnouncement } from "@prisma/client";
import { db, test, check, equal } from "./mongoFixtures";
import { SeasonService } from "../../src/database/SeasonService";
import { Channels } from "../../src/Channels";

test("season announcement lost acknowledgement recovers without claiming identical later content", async () => {
  const stamp = new Date("2026-01-01");
  const seasons = await Promise.all(
    [1160, 1161].map((number) =>
      db.season.create({
        data: {
          number,
          isActive: false,
          lifecycleState: "CLOSED",
          startDate: stamp,
          recapProcessedAt: stamp,
          titlesProcessedAt: stamp,
        },
      })
    )
  );
  const content = "Synthetic identical season announcement";
  const blocks: SeasonAnnouncement[] = [];
  for (const [index, season] of seasons.entries()) {
    blocks.push(
      await db.seasonAnnouncement.create({
        data: {
          seasonId: season.id,
          kind: "RECAP",
          blockIndex: 0,
          marker: "synthetic-announcement-" + season.id,
          content,
          createdAt: new Date(stamp.getTime() + index),
        },
      })
    );
  }
  const original = Channels.announcements;
  const delegate = db.seasonAnnouncement;
  const update = delegate.update;
  const messages = new Map<
    string,
    {
      id: string;
      content: string;
      author: { id: string };
      createdTimestamp: number;
    }
  >();
  let injected = false;
  let sends = 0;
  Channels.announcements = {
    client: { user: { id: "synthetic-bot" } },
    messages: {
      fetch: async (arg: unknown) =>
        typeof arg === "string"
          ? (messages.get(arg) ?? null)
          : new Map(messages),
    },
    send: async (payload: { content: string }) => {
      const id = "synthetic-ack-" + ++sends;
      const message = {
        id,
        content: payload.content,
        author: { id: "synthetic-bot" },
        createdTimestamp: Date.now(),
      };
      messages.set(id, message);
      return message;
    },
  } as any;
  delegate.update = (async (args: any) => {
    if (
      !injected &&
      args.where.id === blocks[0].id &&
      args.data.state === "DELIVERED"
    ) {
      check(
        [...messages.values()].some((message) => message.content === content),
        "Discord send succeeded before database acknowledgement failure"
      );
      injected = true;
      throw new Error("Synthetic announcement acknowledgement failure");
    }
    return update.call(delegate, args);
  }) as typeof update;
  const readBlocks = () =>
    db.seasonAnnouncement.findMany({
      where: { id: { in: blocks.map((block) => block.id) } },
      orderBy: { createdAt: "asc" },
    });
  try {
    await SeasonService.deliverPendingAnnouncements();
    check(injected, "Acknowledgement failure was actually injected");
    const pending = await readBlocks();
    equal(
      pending.map((row) => row.state),
      ["PENDING", "PENDING"],
      "Failed acknowledgement retains work"
    );
    equal(
      pending.map((row) => row.attempts),
      [1, 0],
      "Failure stops later block delivery"
    );
    equal(
      [...messages.values()].filter((message) => message.content === content)
        .length,
      1,
      "Only first identical block sent"
    );
    delegate.update = update;
    await Promise.all([
      SeasonService.deliverPendingAnnouncements(),
      SeasonService.deliverPendingAnnouncements(),
    ]);
    const delivered = await readBlocks();
    equal(
      delivered.map((row) => row.state),
      ["DELIVERED", "DELIVERED"],
      "Both durable acknowledgements completed"
    );
    const identical = [...messages.values()].filter(
      (message) => message.content === content
    );
    equal(
      identical.length,
      2,
      "First message recovered and later identical block sent once"
    );
    equal(
      delivered.map((row) => row.discordMessageId),
      identical.map((message) => message.id),
      "Each season claims its own Discord message"
    );
    await SeasonService.deliverPendingAnnouncements();
    equal(await readBlocks(), delivered, "Acknowledged blocks never repeat");
    equal(
      [...messages.values()].filter((message) => message.content === content)
        .length,
      2,
      "No additional identical sends"
    );
  } finally {
    delegate.update = update;
    Channels.announcements = original;
  }
});
