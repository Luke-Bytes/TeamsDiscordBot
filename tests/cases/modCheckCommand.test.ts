import { MessageFlags } from "discord.js";
import ModCheckCommand from "../../src/commands/ModCheckCommand";
import {
  buildModerationReview,
  observedMinecraftUUIDs,
} from "../../src/logic/ModerationReview";
import { PrismaUtils } from "../../src/util/PrismaUtils";
import { PermissionsUtil } from "../../src/util/PermissionsUtil";
import { prismaClient } from "../../src/database/prismaClient";
import { MojangAPI } from "../../src/api/MojangAPI";
import { MinecraftNameHistoryAPI } from "../../src/api/MinecraftNameHistoryAPI";
import { inspectAccountConsistency } from "../../src/logic/ModerationIssues";
import { test } from "../framework/test";
import { assert } from "../framework/assert";
import {
  createChatInputInteraction,
  createControlInteraction,
} from "../framework/mocks";
import { ModerationPunishmentPanel } from "../../src/commands/ModerationPunishmentPanel";

const firstUUID = "a".repeat(32);
const secondUUID = "b".repeat(32);

const player = {
  id: "P1",
  discordSnowflake: "111111111111111111",
  latestIGN: "New_Name",
  minecraftAccounts: ["Old_Name", "New_Name"],
  primaryMinecraftAccount: firstUUID,
  createdAt: new Date("2024-01-01T00:00:00Z"),
};

function interaction(organiser: boolean) {
  const member = { roles: { cache: { has: () => organiser } } };
  const request = createChatInputInteraction("organiser", {
    strings: { player: "New_Name" },
    guild: {
      id: "guild-1",
      members: {
        cache: { get: () => member },
        fetch: async () => member,
      },
    } as any,
  });
  Object.assign(request, {
    fetchReply: async () => ({ id: "review-message" }),
  });
  return request;
}

function field(embed: any, name: string): string {
  return String(
    embed.data.fields?.find((entry: any) => entry.name === name)?.value ?? ""
  );
}

test("private punishment confirmation is target-bound, single-use and checks organiser role again", async () => {
  const originalPlayer = prismaClient.player.findUnique;
  const originalPunishment = (prismaClient as any).playerPunishment;
  let allowed = true;
  let revokeOnRead = false;
  let writes = 0;
  let record: any = null;
  const guild = {
    id: "guild",
    members: {
      fetch: async () => ({ roles: { cache: { has: () => allowed } } }),
    },
  } as any;
  const opts = { guild, channelId: "staff" };
  try {
    (prismaClient.player as any).findUnique = async ({ where }: any) => {
      if (revokeOnRead) allowed = false;
      return where.id === player.id &&
        where.discordSnowflake === player.discordSnowflake
        ? player
        : null;
    };
    (prismaClient as any).playerPunishment = {
      findMany: async () => (record ? [record] : []),
      findFirst: async () => record,
      create: async ({ data }: any) => {
        writes++;
        record = { id: "ban", ...data };
        return record;
      },
    };
    const panel = new ModerationPunishmentPanel();
    const buildConfirmation = async () => {
      const entry = panel.entry(
        { user: { id: "organiser" }, guildId: "guild", channelId: "staff" },
        player as any,
        "review"
      );
      const open = createControlInteraction(
        "button",
        (entry.toJSON().components[0] as { custom_id: string }).custom_id,
        "organiser",
        opts
      );
      open.message.id = "review";
      open.fetchReply = async () => ({ id: "menu" });
      await panel.handleButton(open);
      const menu = open.replies.find(
        (r: any) => r.type === "editReply"
      ).payload;
      const add = createControlInteraction(
        "button",
        menu.components[0].toJSON().components[0].custom_id,
        "organiser",
        opts
      );
      add.message.id = "menu";
      await panel.handleButton(add);
      const modalId = add.replies
        .find((r: any) => r.type === "modal")
        .payload.toJSON().custom_id;
      const submit = createControlInteraction("modal", modalId, "organiser", {
        ...opts,
        fields: { reason: "attendance", duration: "7d" },
      });
      submit.message.id = "menu";
      submit.fetchReply = async () => ({ id: "confirmation" });
      await panel.handleModal(submit);
      const preview = submit.replies.find(
        (r: any) => r.type === "editReply"
      ).payload;
      assert(
        preview.embeds[0]
          .toJSON()
          .description.includes(player.discordSnowflake),
        "Exact target is shown"
      );
      assert(writes === 0, "Preview does not write");
      const replay = createControlInteraction("modal", modalId, "organiser", {
        ...opts,
        fields: { reason: "attendance", duration: "7d" },
      });
      replay.message.id = "menu";
      await panel.handleModal(replay);
      assert(
        replay.replies[0].payload.flags === MessageFlags.Ephemeral,
        "Modal cannot be replayed"
      );
      return preview.components[0].toJSON().components[0].custom_id;
    };
    const confirm = (id: string, user = "organiser") => {
      const click = createControlInteraction("button", id, user, opts);
      click.message.id = "confirmation";
      return click;
    };
    const denied = await buildConfirmation();
    allowed = false;
    await panel.handleButton(confirm(denied));
    assert(writes === 0, "Lost role prevents mutation");
    allowed = true;
    const lateDenied = await buildConfirmation();
    revokeOnRead = true;
    await panel.handleButton(confirm(lateDenied));
    assert(
      writes === 0,
      "Permission loss during identity lookup prevents mutation"
    );
    revokeOnRead = false;
    allowed = true;
    const id = await buildConfirmation();
    const foreign = confirm(id, "other");
    await panel.handleButton(foreign);
    assert(
      writes === 0 &&
        foreign.replies[0].payload.flags === MessageFlags.Ephemeral,
      "Foreign confirmation denied"
    );
    await Promise.all([
      panel.handleButton(confirm(id)),
      panel.handleButton(confirm(id)),
    ]);
    assert(
      writes === 1 && record.playerId === player.id,
      "Exactly one write for selected player"
    );
  } finally {
    (prismaClient.player as any).findUnique = originalPlayer;
    (prismaClient as any).playerPunishment = originalPunishment;
  }
});

test("Moderation confirmation failure matrix preserves the exact record and never retries uncertain writes", async () => {
  const originalPlayer = prismaClient.player.findUnique;
  const originalPunishment = (prismaClient as any).playerPunishment;
  const originalNow = Date.now;
  let now = originalNow();
  let record: any;
  let attempts = 0;
  let identity = true;
  let outcome: "success" | "conflict" | "unknown" | "lost-write" = "success";
  let expireDuringWrite = false;
  const guild = {
    id: "guild",
    members: { fetch: async () => ({ roles: { cache: { has: () => true } } }) },
  } as any;
  const opts = { guild, channelId: "staff" };
  const fresh = () => ({
    id: "punishment",
    playerId: player.id,
    strikeCount: 2,
    reasons: ["First", "Second"],
    punishmentDates: [new Date(now - 2000), new Date(now - 1000)],
    punishmentExpiry: new Date(now + 60_000),
  });
  const clone = () => structuredClone(record);
  try {
    Date.now = () => now;
    (prismaClient.player as any).findUnique = async () =>
      identity ? player : null;
    (prismaClient as any).playerPunishment = {
      findMany: async () => (record ? [clone()] : []),
      findFirst: async () => {
        if (expireDuringWrite) now += 8 * 24 * 60 * 60_000;
        return record ? clone() : null;
      },
      update: async ({ where, data }: any) => {
        attempts++;
        assert(
          where.playerId === player.id && where.id === record.id,
          "CAS includes exact player and punishment"
        );
        assert(
          where.reasons.equals.join(",") === record.reasons.join(","),
          "CAS includes reviewed history"
        );
        assert(
          where.punishmentDates.equals.length === record.punishmentDates.length,
          "CAS includes dates"
        );
        if (outcome === "conflict")
          throw Object.assign(new Error("CAS conflict"), { code: "P2025" });
        if (outcome === "unknown") throw new Error("Persistence unavailable");
        record = {
          ...record,
          ...data,
          reasons:
            !Array.isArray(data.reasons) && data.reasons?.push
              ? [...record.reasons, data.reasons.push]
              : (data.reasons ?? record.reasons),
          punishmentDates:
            !Array.isArray(data.punishmentDates) && data.punishmentDates?.push
              ? [...record.punishmentDates, data.punishmentDates.push]
              : (data.punishmentDates ?? record.punishmentDates),
          strikeCount: data.strikeCount?.increment
            ? record.strikeCount + data.strikeCount.increment
            : (data.strikeCount ?? record.strikeCount),
        };
        if (outcome === "lost-write")
          throw new Error("Write acknowledgement lost");
        return clone();
      },
    };
    for (const action of ["add", "remove", "expunge"] as const) {
      for (const failure of [
        "stale",
        "identity",
        "deadline",
        "conflict",
        "unknown",
        "lost-write",
        "lost-response",
        "success",
      ] as const) {
        if (action === "expunge" && failure === "deadline") continue;
        const startedAt = now;
        record = fresh();
        expireDuringWrite = false;
        attempts = 0;
        identity = true;
        outcome = "success";
        const panel = new ModerationPunishmentPanel();
        const click = (id: string, message: string) => {
          const i = createControlInteraction("button", id, "organiser", opts);
          i.message.id = message;
          return i;
        };
        const entry = panel.entry(
          { user: { id: "organiser" }, guildId: guild.id, channelId: "staff" },
          player as any,
          "review"
        );
        const open = click(
          (entry.toJSON().components[0] as { custom_id: string }).custom_id,
          "review"
        );
        open.fetchReply = async () => ({ id: "menu" });
        await panel.handleButton(open);
        const menu = open.replies
          .at(-1)
          .payload.components.map((row: any) => row.toJSON());
        let preview: any;
        if (action === "expunge") {
          const select = createControlInteraction(
            "string-select",
            menu[1].components[0].custom_id,
            "organiser",
            { ...opts, values: ["0"] }
          );
          select.message.id = "menu";
          select.fetchReply = async () => ({ id: "confirmation" });
          await panel.handleSelect(select);
          preview = select.replies.at(-1).payload;
        } else {
          const request = click(
            menu[0].components[action === "add" ? 0 : 1].custom_id,
            "menu"
          );
          request.fetchReply = async () => ({ id: "confirmation" });
          await panel.handleButton(request);
          if (action === "add") {
            const form = request.replies.at(-1).payload.toJSON().custom_id;
            const submit = createControlInteraction(
              "modal",
              form,
              "organiser",
              { ...opts, fields: { reason: "New reason", duration: "7d" } }
            );
            submit.message.id = "menu";
            submit.fetchReply = async () => ({ id: "confirmation" });
            await panel.handleModal(submit);
            preview = submit.replies.at(-1).payload;
          } else preview = request.replies.at(-1).payload;
        }
        const id = preview.components[0].toJSON().components[0].custom_id;
        const before = JSON.stringify(record);
        if (failure === "stale")
          record = { ...record, punishmentExpiry: new Date(now + 120_000) };
        if (failure === "identity") identity = false;
        if (failure === "deadline") expireDuringWrite = true;
        if (
          failure === "conflict" ||
          failure === "unknown" ||
          failure === "lost-write"
        )
          outcome = failure;
        const confirm = click(id, "confirmation");
        let responseAttempts = 0;
        if (failure === "lost-response") {
          confirm.editReply = async () => {
            responseAttempts++;
            throw new Error("Discord acknowledgement lost");
          };
          confirm.followUp = async (payload: any) => {
            confirm.replies.push({ type: "followUp", payload });
          };
        }
        let rejected = false;
        try {
          await panel.handleButton(confirm);
        } catch {
          rejected = true;
        }
        const skipped =
          failure === "stale" ||
          failure === "identity" ||
          failure === "deadline";
        assert(
          attempts === (skipped ? 0 : 1),
          action + "/" + failure + ": mutation attempts"
        );
        if (failure === "lost-response") {
          assert(
            !rejected && responseAttempts === 1,
            "Successful write never reclassified by delivery failure"
          );
          const recovery = confirm.replies.at(-1);
          assert(
            recovery.type === "followUp" &&
              recovery.payload.flags === MessageFlags.Ephemeral &&
              recovery.payload.content.includes("Punishment change saved") &&
              recovery.payload.content.includes("/modcheck") &&
              !recovery.payload.content.includes("New reason") &&
              !recovery.payload.content.includes(
                "Discord acknowledgement lost"
              ),
            "Committed punishment recovery remains private and contains no sensitive diagnostics"
          );
        } else {
          assert(!rejected, "Handled failure");
          const content = confirm.replies.at(-1).payload.content;
          const fragment =
            skipped || failure === "conflict"
              ? "state changed"
              : failure === "unknown" || failure === "lost-write"
                ? "could not be verified"
                : "change saved";
          assert(
            content.includes(fragment),
            action + "/" + failure + ": truthful outcome"
          );
        }
        if (
          failure === "identity" ||
          failure === "deadline" ||
          failure === "conflict" ||
          failure === "unknown"
        )
          assert(
            JSON.stringify(record) === before,
            "No mutation on rejected write"
          );
        if (
          failure === "success" ||
          failure === "lost-response" ||
          failure === "lost-write"
        ) {
          if (action === "remove")
            assert(
              record.punishmentExpiry === null && record.reasons.length === 2,
              "Remove preserves history"
            );
          if (action === "expunge")
            assert(
              record.reasons.join(",") === "Second" && record.strikeCount === 1,
              "Expunge removes only selected entry"
            );
          if (action === "add")
            assert(
              record.reasons.length === 3 && record.strikeCount === 3,
              "Add preserves existing strikes"
            );
        }
        await panel.handleButton(click(id, "confirmation"));
        assert(
          attempts === (skipped ? 0 : 1),
          "Confirmation cannot be replayed"
        );
        now = startedAt + 1000;
      }
    }
  } finally {
    Date.now = originalNow;
    (prismaClient.player as any).findUnique = originalPlayer;
    (prismaClient as any).playerPunishment = originalPunishment;
  }
});

test("/modcheck refuses non-organisers before reading the player", async () => {
  const command = new ModCheckCommand();
  const original = PrismaUtils.findPlayer;
  let didRead = false;
  try {
    (PrismaUtils as any).findPlayer = async () => {
      didRead = true;
      return player;
    };
    const request = interaction(false);
    await command.execute(request);
    assert(!didRead, "Unauthorised users must not read player records");
    const reply = request.replies[0];
    assert(reply.type === "reply", "Denial should be immediate");
    assert(
      reply.payload.flags === MessageFlags.Ephemeral,
      "Denial must be private"
    );
  } finally {
    (PrismaUtils as any).findPlayer = original;
  }
});

test("/modcheck shows punishment history, UUID evidence and IGN verification privately", async () => {
  const command = new ModCheckCommand();
  const originalFind = PrismaUtils.findPlayer;
  const originalPunishments = prismaClient.playerPunishment.findMany;
  const originalGames = prismaClient.gameParticipation.findMany;
  const originalEvents = prismaClient.standaloneEvent.findMany;
  const originalSignups = prismaClient.eventSignup.findMany;
  const originalPlayers = prismaClient.player.findMany;
  const originalReverse = MojangAPI.uuidToUsername;
  const lookedUp: string[] = [];
  const originalPermission = PermissionsUtil.hasRole;
  const originalLookup = MojangAPI.lookupUsername;
  const originalHistory = MinecraftNameHistoryAPI.lookupByUUID;
  let signupQueries = 0;
  try {
    (PermissionsUtil as any).hasRole = () => true;
    (MojangAPI as any).lookupUsername = async (name: string) => {
      lookedUp.push(name);
      if (name === "Old_Name") return { status: "notFound" };
      if (name === "Older_Name") return { status: "unavailable" };
      return {
        status: "found",
        uuid: name === "Other_Name" ? secondUUID : firstUUID,
      };
    };
    MojangAPI.uuidToUsername = async () => player.latestIGN;
    MinecraftNameHistoryAPI.lookupByUUID = async (uuid, scope) => {
      assert(
        scope?.guildId === "guild-1",
        "Name history must use invoking guild"
      );
      assert(uuid === firstUUID, "External lookup must use primary UUID");
      return {
        status: "found",
        uuid,
        currentUsername: "New_Name",
        names: [],
        providers: [],
        partial: true,
        suppressed: false,
      };
    };
    (PrismaUtils as any).findPlayer = async () => player;
    (prismaClient.playerPunishment as any).findMany = async () => [
      {
        strikeCount: 2,
        reasons: ["Spam", "Late attendance"],
        punishmentDates: [new Date("2025-02-04"), new Date("2025-03-01")],
        punishmentExpiry: new Date("2099-03-01"),
      },
    ];
    (prismaClient.gameParticipation as any).findMany = async () => [
      { ignUsed: "Old_Name" },
      { ignUsed: "Older_Name" },
    ];
    (prismaClient.standaloneEvent as any).findMany = async (args: any) => {
      assert(args.where.guildId === "guild-1", "Events must be guild-scoped");
      return [{ id: "event1", state: "OPEN" }];
    };
    (prismaClient.eventSignup as any).findMany = async (args: any) => {
      signupQueries++;
      assert(
        args.where.eventId.in[0] === "event1",
        "Signups must be guild-scoped"
      );
      if (args.where.discordUserId) {
        return [
          {
            eventId: "event1",
            status: "CONFIRMED",
            discordUserId: player.discordSnowflake,
            minecraftUUID: secondUUID.toUpperCase(),
            minecraftUsername: "Other_Name",
          },
        ];
      }
      return [
        {
          discordUserId: "222222222222222222",
          minecraftUUID: secondUUID,
          minecraftUsername: "Other_Name",
        },
      ];
    };
    (prismaClient.player as any).findMany = async (args: any) => {
      if (args.where.primaryMinecraftAccount?.equals)
        return args.where.primaryMinecraftAccount.equals === firstUUID
          ? [player]
          : [];
      if (args.where.minecraftAccounts?.has) return [player];
      if (args.where.id?.not) return [];
      assert(args.where.NOT.id === player.id, "Exclude current player");
      return [
        {
          discordSnowflake: "333333333333333333",
          primaryMinecraftAccount: firstUUID,
          minecraftAccounts: [],
        },
      ];
    };

    const request = interaction(true);
    let deferOptions: any;
    const defer = request.deferReply.bind(request);
    (request as any).deferReply = async (options: any) => {
      deferOptions = options;
      return defer(options);
    };
    await command.execute(request);
    assert(request.deferred, "Should defer a result");
    assert(
      deferOptions?.flags === MessageFlags.Ephemeral,
      "Successful result must be private"
    );
    const result = request.replies.find((r: any) => r.type === "editReply");
    const embed = result?.payload?.embeds?.[0];
    assert(!!embed, "Result must be an embed");
    assert(
      field(embed, "Punishments").includes("2 recorded entries") &&
        field(embed, "Punishments").includes("Spam"),
      "Should show actual punishments and dates"
    );
    assert(
      field(embed, "Minecraft accounts observed").includes(
        "2 distinct Minecraft accounts"
      ) &&
        field(embed, "Minecraft accounts observed").includes(
          "Exact switch count unknown"
        ),
      "Should distinguish observed IDs from an unrecorded change count"
    );
    assert(
      field(embed, "Recorded Minecraft names").includes("Older\\_Name") &&
        field(embed, "Recorded Minecraft names").includes("do not establish"),
      "Should include game names without mistaking them for account changes"
    );
    assert(
      field(embed, "Account consistency").includes("active event signup") &&
        field(embed, "Account consistency").includes(
          "same primary Minecraft UUID"
        ),
      "Should flag event identity drift and duplicate ownership"
    );
    assert(
      field(embed, "Possible alt-account overlap").includes(
        "222222222222222222"
      ) &&
        field(embed, "Possible alt-account overlap").includes(
          "333333333333333333"
        ),
      "Should show both confirmed UUID-overlap sources"
    );
    const verification = field(embed, "IGN verification (recorded names)");
    for (const phrase of [
      "Same Minecraft account",
      "Different Minecraft account",
      "not registered",
      "historical match",
      "service unavailable",
    ]) {
      assert(
        verification.includes(phrase),
        `Verification should include: ${phrase}`
      );
    }
    assert(
      lookedUp.length === 4,
      "Should check each distinct local name once, including reuse of current lookup"
    );
    assert(
      field(embed, "Name history (linked account)").includes(
        "0 previous names found"
      ),
      "External history must appear separately"
    );
    assert(
      embed.length <= 6000,
      "Embed must stay within the total Discord limit"
    );
    assert(
      signupQueries === 2,
      "Should inspect signups and related Discord IDs"
    );
    assert(
      result.payload.allowedMentions.parse.length === 0,
      "Names and reasons must never ping anyone"
    );

    MinecraftNameHistoryAPI.lookupByUUID = async () => {
      throw new Error("Mock provider outage");
    };
    const failed = interaction(true);
    await command.execute(failed);
    const failedEmbed = failed.replies.find((r: any) => r.type === "editReply")
      ?.payload?.embeds?.[0];
    assert(
      !!failedEmbed,
      "External outage must not prevent the moderation embed"
    );
    assert(
      field(failedEmbed, "Punishments") === field(embed, "Punishments"),
      "Punishment evidence must be preserved"
    );
    assert(
      field(failedEmbed, "Possible alt-account overlap") ===
        field(embed, "Possible alt-account overlap"),
      "External outage must not affect alt assessment"
    );
    assert(
      field(failedEmbed, "Name history (linked account)").includes(
        "unavailable"
      ),
      "External outage must be reported separately"
    );
  } finally {
    (PrismaUtils as any).findPlayer = originalFind;
    (prismaClient.playerPunishment as any).findMany = originalPunishments;
    (prismaClient.gameParticipation as any).findMany = originalGames;
    (prismaClient.standaloneEvent as any).findMany = originalEvents;
    (prismaClient.eventSignup as any).findMany = originalSignups;
    (prismaClient.player as any).findMany = originalPlayers;
    MojangAPI.uuidToUsername = originalReverse;
    (PermissionsUtil as any).hasRole = originalPermission;
    (MojangAPI as any).lookupUsername = originalLookup;
    MinecraftNameHistoryAPI.lookupByUUID = originalHistory;
  }
});

test("/modcheck reports verified Minecraft and data consistency problems", () => {
  const diagnostics = inspectAccountConsistency(
    {
      ...player,
      minecraftAccounts: ["Old_Name", secondUUID],
    },
    [
      {
        reasons: ["Afk", "Late"],
        punishmentDates: [new Date("2025-03-01")],
        strikeCount: 3,
      },
      { reasons: [], punishmentDates: [], strikeCount: 0 },
    ],
    [
      { minecraftUUID: secondUUID, minecraftUsername: "Old_Name" },
      { minecraftUUID: "invalid", minecraftUsername: "Bad_Name" },
    ],
    [
      {
        discordSnowflake: "222222222222222222",
        primaryMinecraftAccount: firstUUID,
      },
    ],
    [{ discordSnowflake: "333333333333333333" }],
    { status: "found", uuid: secondUUID }
  );
  const explanations = diagnostics.issues
    .map((issue) => issue.explanation)
    .join("\n");
  for (const phrase of [
    "another player record",
    "Another player record claims the same primary Minecraft UUID",
    "different UUID from the current player link",
    "invalid Minecraft UUID",
    "Multiple punishment records",
    "dates have different counts",
    "strike count",
    "different Minecraft UUID than the stored primary link",
    "malformed",
  ]) {
    assert(explanations.includes(phrase), `Should detect: ${phrase}`);
  }
  assert(
    diagnostics.issues.every(
      (issue) => issue.severity === "action" || issue.severity === "review"
    ),
    "Issues must be explicitly classified"
  );
});

test("/modcheck distinguishes historical changes, rename and service outages from errors", () => {
  const noIssues = inspectAccountConsistency(
    player,
    [],
    [
      {
        minecraftUUID: firstUUID.toUpperCase(),
        minecraftUsername: player.latestIGN,
      },
    ],
    [],
    [],
    { status: "found", uuid: firstUUID }
  );
  assert(
    noIssues.issues.length === 0,
    "Consistent active signups must not be flagged"
  );
  assert(
    noIssues.liveCheck.includes("resolves to the stored primary"),
    "Shows successful verification"
  );

  const unavailable = inspectAccountConsistency(player, [], [], [], [], {
    status: "unavailable",
  });
  assert(
    unavailable.issues.length === 0,
    "Service outages are not account issues"
  );
  assert(
    unavailable.liveCheck.includes("unavailable"),
    "Report limited verification"
  );

  const rename = inspectAccountConsistency(player, [], [], [], [], {
    status: "notFound",
  });
  assert(
    rename.issues.length === 1 && rename.issues[0].severity === "review",
    "An unresolvable IGN needs investigation but is not a proven identity conflict"
  );

  const legacy = inspectAccountConsistency(
    { ...player, primaryMinecraftAccount: "Old_Name", latestIGN: null },
    [],
    [],
    [],
    []
  );
  assert(
    legacy.issues.some((issue) =>
      issue.explanation.includes("not a valid UUID")
    ) &&
      legacy.issues.some((issue) =>
        issue.explanation.includes("IGN is missing")
      ),
    "Invalid legacy identity data must be visible"
  );
});

test("/modcheck does not turn IGN changes or lack of overlap into an alt verdict", () => {
  const uuidList = observedMinecraftUUIDs(player as any, [
    {
      discordUserId: player.discordSnowflake,
      minecraftUUID: firstUUID.toUpperCase(),
      minecraftUsername: "Old_Name",
    },
  ]);
  assert(uuidList.length === 1, "Case-insensitive duplicate UUIDs count once");
  const embed = buildModerationReview(
    player as any,
    [],
    [{ ignUsed: "EvenOlderName" }],
    [],
    [],
    []
  );
  assert(
    field(embed, "Minecraft accounts observed").includes(
      "1 distinct Minecraft account"
    ) &&
      field(embed, "Minecraft accounts observed").includes(
        "Exact switch count unknown"
      ),
    "A list of names should not be counted as changes of account"
  );
  assert(
    field(embed, "Possible alt-account overlap").includes(
      "No shared Minecraft accounts found"
    ),
    "No identified link is not proof that someone is not an alt"
  );
  for (const item of embed.data.fields ?? []) {
    assert(
      (item.value?.length ?? 0) <= 1024,
      "All fields fit Discord embed limits"
    );
  }
});
