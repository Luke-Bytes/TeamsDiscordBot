import {
  db,
  test,
  check,
  equal,
  player,
  season,
  rejects,
} from "./mongoFixtures";
import { SeasonService } from "../../src/database/SeasonService";
import { Channels } from "../../src/Channels";
import { TitleService } from "../../src/logic/TitleService";
import {
  changeUnlockedTitles,
  runTitleTransaction,
} from "../../src/database/TitlePersistence";
import LeaderboardsCommand from "../../src/commands/LeaderboardsCommand";
import { GameInstance } from "../../src/database/GameInstance";
import { EmbedBuilder } from "discord.js";
import { LeaderBoardFeed } from "../../src/logic/gameFeed/LeaderBoardFeed";
import { executeAiTool } from "../../src/ai/AiTools";

test("Navi personal season win-rate rank complete population ties and exact scope", async () => {
  const ranked = await season(391);
  const relaxed = await db.season.create({
    data: {
      number: 392,
      type: "RELAXED",
      isActive: false,
      startDate: new Date("2026-01-01"),
    },
  });
  const players = Array.from({ length: 60 }, (_, i) => ({
    id: "navi-rank-" + i,
    discordSnowflake: String(200000000000000000n + BigInt(i)),
    minecraftAccounts: [],
    latestIGN: "NaviRank" + i,
  }));
  await db.player.createMany({ data: players });
  const rankedRows = players.map((p, i) => ({
    playerId: p.id,
    seasonId: ranked.id,
    wins: i === 0 ? 2 : i === 1 ? 4 : i < 21 ? 9 : i === 59 ? 0 : 1,
    losses: i === 0 ? 1 : i === 1 ? 2 : i < 21 ? 1 : i === 59 ? 0 : 9,
    elo: i === 0 ? 2500 : 1000,
  }));
  await db.playerStats.createMany({ data: rankedRows });
  await db.playerStats.createMany({
    data: rankedRows.map((row, i) => ({
      ...row,
      seasonId: relaxed.id,
      wins: i === 0 ? 1 : 0,
      losses: i === 0 ? 0 : 2,
    })),
  });
  const caller = {
    guildId: "integration",
    discordUserId: players[0].discordSnowflake,
    verifyMembership: async () => ({ member: true, organiser: false }),
  };
  const result = (await executeAiTool(
    "get_my_win_rate_rank",
    '{"season":391}',
    caller
  )) as Record<string, unknown>;
  equal(
    [
      result.status,
      result.rank,
      result.population,
      result.winRatePercent,
      result.type,
    ],
    ["ok", 20, 59, 66.7, "RANKED"],
    "Exact full-population rank, not Elo"
  );
  const tie = (await executeAiTool("get_my_win_rate_rank", '{"season":391}', {
    ...caller,
    discordUserId: players[1].discordSnowflake,
  })) as Record<string, unknown>;
  equal(tie.rank, 20, "Different sample sizes share an exact-ratio rank");
  const zero = (await executeAiTool("get_my_win_rate_rank", '{"season":391}', {
    ...caller,
    discordUserId: players[59].discordSnowflake,
  })) as Record<string, unknown>;
  equal(zero.status, "no_games", "Zero-game players are not ranked");
  const other = (await executeAiTool(
    "get_my_win_rate_rank",
    '{"season":392}',
    caller
  )) as Record<string, unknown>;
  equal(
    [other.rank, other.population, other.type],
    [1, 60, "RELAXED"],
    "Relaxed season has its own statistical population"
  );
});

test("leaderboards ranked relaxed tie breaks and pagination", async () => {
  const ranked = await season(401);
  const relaxed = await db.season.create({
    data: {
      number: 402,
      type: "RELAXED",
      isActive: false,
      startDate: new Date("2026-01-01"),
    },
  });
  const empty = await db.season.create({
    data: { number: 403, isActive: false, startDate: new Date("2026-01-01") },
  });
  const players = await Promise.all(
    Array.from({ length: 12 }, (_, i) => player(400 + i))
  );
  const fixture = players.map((p, i) => ({
    playerId: p.id,
    elo: 1500 - Math.floor(i / 2) * 50,
    wins: i % 3,
    biggestWinStreak: i % 2,
    name: p.latestIGN!,
    id: "ranking-" + String(i).padStart(2, "0"),
  }));
  await db.playerStats.createMany({
    data: fixture.map(({ name: _name, ...r }) => ({
      ...r,
      seasonId: ranked.id,
    })),
  });
  await db.playerStats.createMany({
    data: fixture.map(({ name: _name, ...r }) => ({
      ...r,
      id: "relaxed-" + r.id,
      seasonId: relaxed.id,
    })),
  });
  const cmd = new LeaderboardsCommand() as unknown as {
    generateLeaderboardEmbed(
      page: number,
      user: string,
      seasonNumber: number
    ): Promise<{ embed: EmbedBuilder; page: number; totalPages: number }>;
  };
  const expectedRanked = [...fixture].sort(
    (a, b) => b.elo - a.elo || a.id.localeCompare(b.id)
  );
  const expectedRelaxed = [...fixture].sort(
    (a, b) =>
      b.wins - a.wins ||
      b.biggestWinStreak - a.biggestWinStreak ||
      a.id.localeCompare(b.id)
  );
  for (const [s, expected] of [
    [ranked, expectedRanked],
    [relaxed, expectedRelaxed],
  ] as const) {
    const first = await cmd.generateLeaderboardEmbed(
      0,
      players[11].discordSnowflake,
      s.number
    );
    const second = await cmd.generateLeaderboardEmbed(
      99,
      players[11].discordSnowflake,
      s.number
    );
    equal(
      [first.totalPages, second.page, second.totalPages],
      [2, 1, 2],
      "Page count and clamp"
    );
    const names = [
      ...first.embed.toJSON().fields!,
      ...second.embed.toJSON().fields!,
    ].map((f) => f.name.match(/\*\*(Player\d+)\*\*/)?.[1]);
    equal(
      names,
      expected.map((r) => r.name),
      "Order agrees with independent sort"
    );
    await db.season.updateMany({
      where: { isActive: true },
      data: { isActive: false },
    });
    await db.season.update({ where: { id: s.id }, data: { isActive: true } });
    const feed = await new LeaderBoardFeed().generateEmbed();
    equal(
      feed
        .toJSON()
        .fields!.map((f) => f.name.match(/\*\*(Player\d+)\*\*/)?.[1]),
      expected.slice(0, 10).map((r) => r.name),
      "Feed agrees with independent sort"
    );
    const navi = (await executeAiTool(
      "get_leaderboard",
      JSON.stringify({ season: s.number, limit: 10 }),
      {
        discordUserId: players[11].discordSnowflake,
        guildId: "synthetic-guild",
        verifyMembership: async () => ({ member: true, organiser: false }),
      }
    )) as {
      status: string;
      entries: { player: string; position: number; elo: number | null }[];
    };
    equal(navi.status, "ok", "Navi leaderboard succeeds");
    equal(
      navi.entries.map((r) => r.player),
      expected.slice(0, 10).map((r) => r.name),
      "Navi agrees with command and feed"
    );
    equal(
      navi.entries.map((r) => r.elo),
      expected.slice(0, 10).map((r) => (s.type === "RELAXED" ? null : r.elo)),
      "Navi Elo follows season type"
    );
    if (s.id === ranked.id)
      check(
        first.embed.toJSON().footer?.text.includes("#12"),
        "Off-page personal rank correct"
      );
    else
      check(
        first.embed.toJSON().footer?.text.includes("Unranked"),
        "Relaxed has no Elo ranking"
      );
  }
  const blank = await cmd.generateLeaderboardEmbed(
    9,
    players[0].discordSnowflake,
    empty.number
  );
  equal(
    [blank.page, blank.totalPages, blank.embed.toJSON().fields?.length ?? 0],
    [0, 1, 0],
    "Empty leaderboard"
  );
});

test("titles real rollback tied competition ranks and concurrent changes", async () => {
  const s = await season(410);
  const a = await player(430),
    b = await player(431),
    c = await player(432);
  await db.playerStats.createMany({
    data: [
      { playerId: a.id, seasonId: s.id, elo: 1600, wins: 25 },
      { playerId: b.id, seasonId: s.id, elo: 1600 },
      { playerId: c.id, seasonId: s.id, elo: 1500 },
    ],
  });
  await rejects(
    TitleService.reconcile(s.id, async (tx) => {
      await tx.season.update({
        where: { id: s.id },
        data: { titlesProcessedAt: new Date() },
      });
      await tx.seasonAnnouncement.create({
        data: {
          seasonId: s.id,
          kind: "TITLES",
          blockIndex: 0,
          marker: "test",
          content: "test",
        },
      });
      throw new Error("Synthetic closure rollback");
    }),
    /Synthetic closure rollback/
  );
  equal(
    await db.profile.count({ where: { playerId: { in: [a.id, b.id, c.id] } } }),
    0,
    "Title writes rolled back"
  );
  equal(
    await db.seasonAnnouncement.count({ where: { seasonId: s.id } }),
    0,
    "Outbox rolled back"
  );
  equal(
    (await db.season.findUniqueOrThrow({ where: { id: s.id } }))
      .titlesProcessedAt,
    null,
    "Checkpoint rolled back"
  );
  const result = await TitleService.reconcile(s.id, async (tx, titles) => {
    check(titles.newlyUnlocked.length >= 3, "Awards calculated");
    await tx.seasonAnnouncement.create({
      data: {
        seasonId: s.id,
        kind: "TITLES",
        blockIndex: 0,
        marker: "test",
        content: titles.blocks.join("\n"),
      },
    });
    await tx.season.update({
      where: { id: s.id },
      data: { titlesProcessedAt: new Date() },
    });
  });
  check(result.newlyUnlocked.length >= 3, "Committed award results");
  const get = async (id: string) =>
    (await db.profile.findUniqueOrThrow({ where: { playerId: id } }))
      .unlockedTitles;
  for (const p of [a, b])
    check(
      (await get(p.id)).includes("CHAMPION") &&
        (await get(p.id)).includes("ACE"),
      "Tied first place awards"
    );
  check(
    (await get(c.id)).includes("ELITE") && !(await get(c.id)).includes("ACE"),
    "Third competition rank award"
  );
  check((await get(a.id)).includes("UNYIELDING"), "Lifetime win award");
  equal(
    (
      await TitleService.reconcile(s.id, async () => {
        throw new Error("Checkpoint should prevent repeated callback");
      })
    ).newlyUnlocked.length,
    0,
    "Checkpoint makes retry idempotent"
  );
  await Promise.all([
    runTitleTransaction((tx) => changeUnlockedTitles(tx, a.id, ["manual-one"])),
    runTitleTransaction((tx) => changeUnlockedTitles(tx, a.id, ["manual-two"])),
  ]);
  const unlocked = await get(a.id);
  check(
    ["manual-one", "manual-two", "CHAMPION"].every((t) => unlocked.includes(t)),
    "Concurrent title writes preserve all awards"
  );
  const outbox = await db.seasonAnnouncement.findUniqueOrThrow({
    where: {
      seasonId_kind_blockIndex: {
        seasonId: s.id,
        kind: "TITLES",
        blockIndex: 0,
      },
    },
  });
  equal(outbox.state, "PENDING", "Title outbox committed with awards");
  // This test deliberately does not deliver its synthetic announcement. Remove
  // only its own outbox row before testing independent announcement delivery.
  await db.seasonAnnouncement.delete({ where: { id: outbox.id } });
});

test("season concurrent bootstrap rollover deferral and stale closure", async () => {
  GameInstance.getInstance().reset();
  await db.season.updateMany({
    where: { isActive: true },
    data: { isActive: false },
  });
  const original = Channels.announcements;
  const messages: string[] = [];
  let fail = true;
  Channels.announcements = {
    send: async ({ content }: { content: string }) => {
      if (fail) throw new Error("Synthetic delivery failure");
      messages.push(content);
      return { id: String(messages.length) };
    },
  } as any;
  try {
    const outcomes = await Promise.allSettled([
      SeasonService.bootstrap("RELAXED", 420),
      SeasonService.bootstrap("RELAXED", 420),
    ]);
    equal(
      outcomes.filter((r) => r.status === "fulfilled").length,
      1,
      "Only one bootstrap"
    );
    const active = await SeasonService.requireActiveSeason();
    equal(active.number, 420, "Expected active season");
    const pending = await db.seasonAnnouncement.findUniqueOrThrow({
      where: {
        seasonId_kind_blockIndex: {
          seasonId: active.id,
          kind: "NEW_SEASON",
          blockIndex: 0,
        },
      },
    });
    check(
      pending.state === "PENDING" && pending.attempts > 0,
      "Failed delivery remains pending"
    );
    // Reproduce a delayed Relaxed announcement after the organiser changes
    // the unused season to Ranked. The real outbox must use current settings.
    await SeasonService.configure({
      currentType: "RANKED",
      gameLimit: 20,
      monthLimit: 2,
    });
    fail = false;
    await SeasonService.deliverPendingAnnouncements();
    const delivered = await db.seasonAnnouncement.findUniqueOrThrow({
      where: { id: pending.id },
    });
    equal(delivered.state, "DELIVERED", "Announcement retry delivered");
    check(
      delivered.content.includes("Season 420 is now live - Ranked!") &&
        delivered.content.includes("20 games") &&
        delivered.content.includes("2 calendar month(s)") &&
        messages.includes(delivered.content),
      "Delayed announcement uses current season type and limits"
    );
    const customEnd = new Date(Date.now() + 86_400_000);
    await SeasonService.configure({
      scheduledEndAt: customEnd,
      gameLimit: null,
    });
    const custom = await SeasonService.requireActiveSeason();
    equal(
      [custom.scheduledEndAt, custom.rolloverDeadline, custom.gameLimit],
      [customEnd, customEnd, null],
      "Date-only override persists in MongoDB"
    );
    await SeasonService.configure({ scheduledEndAt: null, gameLimit: 20 });
    const restored = await SeasonService.requireActiveSeason();
    equal(
      [restored.scheduledEndAt, restored.rolloverDeadline],
      [null, SeasonService.calculateDeadline(restored.startDate, 2)],
      "Clearing custom date restores calendar deadline"
    );
    // Legacy missing lifecycle state and scheduled rollover with active game.
    await db.$runCommandRaw({
      update: "Season",
      updates: [
        { q: { _id: active.id }, u: { $unset: { lifecycleState: "" } } },
      ],
    });
    await db.season.update({
      where: { id: active.id },
      data: { firstRolloverAt: new Date("2000-01-01") },
    });
    equal(
      await SeasonService.evaluateRollover(true),
      { closed: false, pending: true },
      "Active game defers rollover"
    );
    equal(
      (await SeasonService.requireActiveSeason()).id,
      active.id,
      "Same season remains active"
    );
    const rollover = await Promise.all([
      SeasonService.evaluateRollover(false),
      SeasonService.evaluateRollover(false),
    ]);
    equal(rollover.filter((r) => r.closed).length, 1, "One rollover");
    const next = await SeasonService.requireActiveSeason();
    equal([next.number, next.type], [421, "RELAXED"], "Relaxed successor");
    equal(
      await db.season.count({ where: { isActive: true } }),
      1,
      "Exactly one active season"
    );
    const closed = await db.season.findUniqueOrThrow({
      where: { id: active.id },
    });
    check(
      closed.lifecycleState === "CLOSED" &&
        closed.successorSeasonId === next.id &&
        closed.titlesProcessedAt &&
        closed.recapProcessedAt,
      "Closure and checkpoints persisted"
    );
    await rejects(
      SeasonService.closeActiveSeason("MANUAL", undefined, active.id),
      /changed/
    );
    const ranked = await SeasonService.closeActiveSeason(
      "MANUAL",
      undefined,
      next.id
    );
    equal([ranked.number, ranked.type], [422, "RANKED"], "Ranked successor");
    check(
      messages.some((m) => m.includes("Season 421 is now live - Relaxed!")) &&
        messages.some((m) => m.includes("Season 422 is now live - Ranked!")),
      "Both successors have their own delivered new-season announcement"
    );
  } finally {
    Channels.announcements = original;
  }
});

test("restore exact previous season safely and permit its successor number to be reused", async () => {
  GameInstance.getInstance().reset();
  const latest = await db.season.findFirstOrThrow({
    orderBy: { number: "desc" },
  });
  const previous = await season(latest.number + 1);
  const member = await player(99001);
  const stats = await db.playerStats.create({
    data: { playerId: member.id, seasonId: previous.id, elo: 1234, wins: 10 },
  });
  const original = Channels.announcements;
  Channels.announcements = {
    send: async () => ({ id: "activation-message" }),
  } as any;
  try {
    await SeasonService.configure({
      scheduledEndAt: new Date(Date.now() + 86_400_000),
    });
    const current = await SeasonService.closeActiveSeason(
      "MANUAL",
      undefined,
      previous.id
    );
    const request = await SeasonService.previewActivation(previous.number);
    const unused = await db.playerStats.create({
      data: { playerId: member.id, seasonId: current.id, wins: 1 },
    });
    await rejects(SeasonService.activate(request), /non-default/);
    equal(
      (await SeasonService.requireActiveSeason()).id,
      current.id,
      "Rejected activation retains current season"
    );
    await db.playerStats.update({
      where: { id: unused.id },
      data: { wins: 0 },
    });
    const result = await SeasonService.activate(request);
    equal(
      [result.id, result.isActive, result.lifecycleState],
      [previous.id, true, "ACTIVE"],
      "Same previous season restored"
    );
    equal(
      [
        result.gameLimit,
        result.monthLimit,
        result.firstRolloverAt,
        result.scheduledEndAt,
        result.rolloverDeadline,
        result.closureReason,
        result.successorSeasonId,
        result.closedAt,
        result.titlesProcessedAt,
        result.recapProcessedAt,
      ],
      Array(10).fill(null),
      "Closure and automatic rollover state cleared"
    );
    equal(
      await db.playerStats.findUnique({ where: { id: stats.id } }),
      stats,
      "Original Elo and stats untouched"
    );
    equal(
      await db.season.count({ where: { id: current.id } }),
      0,
      "Unused successor removed"
    );
    equal(
      await db.playerStats.count({ where: { seasonId: current.id } }),
      0,
      "Only baseline rows removed"
    );
    equal(
      await db.seasonAnnouncement.count({
        where: { seasonId: { in: [previous.id, current.id] } },
      }),
      0,
      "Obsolete delivery records removed"
    );
    equal(
      await SeasonService.evaluateRollover(false),
      { closed: false, pending: false },
      "No immediate rollover"
    );
    await rejects(SeasonService.activate(request), /preceding/);
    const again = await SeasonService.closeActiveSeason(
      "MANUAL",
      undefined,
      previous.id
    );
    equal(
      again.number,
      current.number,
      "Next rollover reuses the removed season number"
    );
    await rejects(SeasonService.activate(request), /preceding/);
  } finally {
    Channels.announcements = original;
  }
});
