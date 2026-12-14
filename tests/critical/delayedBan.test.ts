import { AnniClass } from "@prisma/client";
import { EmbedBuilder, type Client, type Guild } from "discord.js";
import { test } from "../framework/test";
import { assert } from "../framework/assert";
import ClassbanCommand from "../../src/commands/ClassbanCommand";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import { PlayerInstance } from "../../src/database/PlayerInstance";
import {
  createChatInputInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import { ConfigManager } from "../../src/ConfigManager";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import TeamCommand from "../../src/commands/TeamCommand";

function setupDelayedGame(phase = 3) {
  const game = CurrentGameManager.getCurrentGame();
  game.reset();
  game.announced = true;
  game.classBanMode = "shared";
  game.setClassBanLimit(2);
  game.settings.delayedBan = phase;
  return game;
}

type EmbedPayload = { embeds?: EmbedBuilder[] };

async function delayedDelivery(host: "available" | "unknown" | "unreachable") {
  const command = new ClassbanCommand();
  const game = setupDelayedGame();
  const guild = new FakeGuild();
  const config = ConfigManager.getConfig();
  const sent: Array<{ channel: string; payload: EmbedPayload }> = [];
  const direct: EmbedPayload[] = [];
  const local: EmbedPayload[] = [];
  const originalSend = DiscordUtil.sendMessage;
  const originalMember = DiscordUtil.getGuildMember;
  DiscordUtil.getGuildMember = (interaction) =>
    guild.members.cache.get(interaction.user.id) as unknown as ReturnType<
      typeof DiscordUtil.getGuildMember
    >;
  const previousTeam = TeamCommand.instance;
  TeamCommand.instance = undefined;
  let fetched = 0;

  // Never read, overwrite or delete the checkout's actual host configuration.
  const hostLookup = command as unknown as {
    loadHostDiscordId: (ign?: string | null) => string | null;
  };
  hostLookup.loadHostDiscordId = () =>
    host === "unknown" ? null : "fixture-host";
  const client = {
    users: {
      fetch: async (id: string) => {
        fetched++;
        assert(id === "fixture-host", "Only the verified host is contacted");
        if (host === "unreachable") throw new Error("Fixture DM blocked");
        return {
          send: async (payload: EmbedPayload) => {
            direct.push(payload);
          },
        };
      },
    },
  } as unknown as Client;
  DiscordUtil.sendMessage = (async (channel: string, payload: EmbedPayload) => {
    sent.push({ channel, payload });
  }) as typeof DiscordUtil.sendMessage;

  try {
    game.host = "FixtureHost";
    for (const [team, cls] of [
      ["RED", "scout"],
      ["BLUE", "warrior"],
    ] as const) {
      const id = "captain-" + team;
      const member = guild.addMember(
        new FakeGuildMember(id, [
          config.roles.captainRole,
          config.roles[team === "RED" ? "redTeamRole" : "blueTeamRole"],
        ])
      );
      game.teams[team].push({
        discordSnowflake: id,
        ignUsed: id,
        captain: true,
      } as PlayerInstance);
      const channelId =
        config.channels[team === "RED" ? "redTeamChat" : "blueTeamChat"];
      const interaction = createChatInputInteraction(id, {
        guild: guild as unknown as Guild,
        member,
        subcommand: "ban",
        channelId,
        channel: {
          id: channelId,
          send: async (payload: EmbedPayload) => {
            local.push(payload);
          },
        } as NonNullable<
          Parameters<typeof createChatInputInteraction>[1]
        >["channel"],
        strings: { class: cls },
      });
      Object.assign(interaction, { client });
      await command.execute(interaction);
    }
    assert(game.getTotalCaptainBans() === 2, "Both captain bans recorded");
    const summaries = sent.filter((item) => item.payload.embeds?.length);
    assert(
      ["gameFeed", "redTeamChat", "blueTeamChat"].every((channel) =>
        summaries.some((item) => item.channel === channel)
      ),
      "Summary delivered to each expected channel"
    );
    return { summaries, direct, local, fetched };
  } finally {
    DiscordUtil.sendMessage = originalSend;
    DiscordUtil.getGuildMember = originalMember;
    TeamCommand.instance = previousTeam;
    game.reset();
  }
}

test("Delayed ban hides bans publicly and DMs host", async () => {
  const { summaries, direct, local, fetched } =
    await delayedDelivery("available");
  assert(fetched === 1 && direct.length === 1, "Only one host DM");
  const dm = direct[0].embeds?.[0].toJSON();
  assert(
    dm?.description?.includes("Phase 3"),
    "Host receives activation phase"
  );
  assert(
    dm?.fields?.[0]?.value.includes("Scout") &&
      dm?.fields?.[0]?.value.includes("Warrior"),
    "Host receives both secret class names"
  );
  for (const { payload } of summaries) {
    const embed = payload.embeds?.[0].toJSON();
    assert(
      embed?.description?.includes("Phase 3"),
      "Public summary includes phase"
    );
    assert(!embed?.fields?.length, "Public summary does not list bans");
  }
  assert(
    !/Scout|Warrior/i.test(JSON.stringify([...summaries, ...local])),
    "No secret ban names in any ordinary acknowledgement or summary"
  );
});

test("Delayed ban skips host DM when host is unknown", async () => {
  const { summaries, direct, fetched } = await delayedDelivery("unknown");
  assert(fetched === 0 && direct.length === 0, "No unverified host DM");
  // Existing fallback is intentionally recorded as a limitation, not a privacy guarantee.
  assert(
    summaries.every(({ payload }) =>
      payload.embeds?.[0].toJSON().title?.includes("Class Bans Locked In")
    ),
    "Legacy full-list fallback occurs when host is unknown"
  );
});

test("Delayed ban DM failure does not block announcements", async () => {
  const { summaries, direct, fetched } = await delayedDelivery("unreachable");
  assert(
    fetched === 1 && direct.length === 0,
    "Failed host delivery is not reported as sent"
  );
  assert(
    summaries.every(({ payload }) =>
      payload.embeds?.[0].toJSON().title?.includes("Class Bans Locked In")
    ),
    "Legacy full-list fallback occurs when host DM fails"
  );
});

async function viewBans() {
  const command = new ClassbanCommand();
  const interaction = createChatInputInteraction("fixture-captain", {
    subcommand: "bans",
  });
  await command.execute(interaction);
  return (
    interaction.replies.find((r) => r.type === "reply")?.payload
      ?.embeds?.[0] as EmbedBuilder | undefined
  )?.toJSON();
}

test("Delayed ban /class bans still blocked until both bans used", async () => {
  const game = setupDelayedGame(2);
  try {
    game.settings.sharedCaptainBannedClasses = [AnniClass.SCOUT];
    game.markCaptainHasBanned("RC");
    const view = await viewBans();
    assert(
      view?.description?.includes("not available"),
      "Early view is blocked"
    );
    assert(
      !JSON.stringify(view).includes("Scout"),
      "Early view never exposes a secret class"
    );
  } finally {
    game.reset();
  }
});

test("Delayed ban count is unique across organiser/captains", async () => {
  const game = setupDelayedGame(2);
  try {
    game.settings.organiserBannedClasses = [AnniClass.SCOUT];
    game.settings.sharedCaptainBannedClasses = [
      AnniClass.SCOUT,
      AnniClass.WARRIOR,
    ];
    game.settings.nonSharedCaptainBannedClasses = {
      RED: [AnniClass.WARRIOR],
      BLUE: [],
    };
    game.markCaptainHasBanned("RC");
    game.markCaptainHasBanned("BC");
    const view = await viewBans();
    assert(view?.description?.includes("**2**"), "Unique total across sources");
    assert(!view?.fields?.length, "No names in delayed view");
  } finally {
    game.reset();
  }
});

test("Delayed ban counts both teams even if classBanMode is opponentOnly", async () => {
  const game = setupDelayedGame(4);
  try {
    game.classBanMode = "opponentOnly";
    game.settings.nonSharedCaptainBannedClasses = {
      RED: [AnniClass.SCOUT],
      BLUE: [AnniClass.WARRIOR],
    };
    game.markCaptainHasBanned("RC");
    game.markCaptainHasBanned("BC");
    const view = await viewBans();
    assert(view?.description?.includes("**2**"), "Total across teams");
    assert(!view?.fields?.length, "No names in delayed view");
  } finally {
    game.reset();
  }
});

test("Non-delayed ban still shows full list", async () => {
  const game = setupDelayedGame(0);
  try {
    game.settings.sharedCaptainBannedClasses = [
      AnniClass.SCOUT,
      AnniClass.WARRIOR,
    ];
    game.markCaptainHasBanned("RC");
    game.markCaptainHasBanned("BC");
    const view = await viewBans();
    assert(
      view?.fields?.some(
        (field) =>
          field.value.includes("Scout") && field.value.includes("Warrior")
      ),
      "Normal view includes class names"
    );
  } finally {
    game.reset();
  }
});
