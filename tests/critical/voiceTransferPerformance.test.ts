import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  FakeGuild,
  FakeGuildMember,
  FakeVoiceChannel,
} from "../framework/mocks";
import { fetchGuildMembers } from "../../src/util/DiscordFailures";
import { ConfigManager } from "../../src/ConfigManager";
import { GameInstance } from "../../src/database/GameInstance";
import TeamCommand from "../../src/commands/TeamCommand";
import {
  assignTeamRolesAfterPicking,
  assignTeamVCAfterPicking,
} from "../../src/commands/GameCommand";

test("Empty member verification skips Discord requests and logging", async () => {
  const guild = new FakeGuild();
  let requests = 0;
  guild.members.fetch = async () => {
    requests++;
    throw new Error("Unexpected member fetch");
  };
  const originalInfo = console.info;
  const logs: string[] = [];
  console.info = (...args: unknown[]) => {
    logs.push(args.join(" "));
  };
  try {
    const results = await fetchGuildMembers(guild as any, []);
    assertEqual(results.size, 0, "Empty request returns an empty map");
    assertEqual(requests, 0, "No Discord requests");
    assertEqual(logs.length, 0, "No empty-fetch INFO logs");
  } finally {
    console.info = originalInfo;
  }
});

test("Targeted member verification deduplicates and chunks Gateway requests", async () => {
  const guild = new FakeGuild();
  const ids = Array.from({ length: 202 }, (_, i) => String(i + 1000));
  ids.forEach((id) => guild.addMember(new FakeGuildMember(id)));
  const originalFetch = guild.members.fetch;
  const requests: any[] = [];
  guild.members.fetch = async (input: any) => {
    requests.push(input);
    return originalFetch(input);
  };
  const results = await fetchGuildMembers(guild as any, [...ids, ids[0]]);
  assertEqual(results.size, 202, "Every distinct member verified");
  assertEqual(requests.length, 3, "Only three targeted Gateway requests");
  assert(
    requests.map((r) => r.user.length).join(",") === "100,100,2",
    "Gateway request size is bounded"
  );
  assert(
    [...results.values()].every((r) => r.status === "fulfilled" && r.value),
    "All members verified"
  );
});

test("Gateway omissions fall back to forced REST and distinguish departure from uncertainty", async () => {
  const guild = new FakeGuild();
  const found = guild.addMember(new FakeGuildMember("present"));
  const fallback = guild.addMember(new FakeGuildMember("fallback"));
  const requests: string[] = [];
  guild.members.fetch = async (input: any) => {
    if (Array.isArray(input.user)) return new Map([[found.id, found]]);
    assert(input.force === true, "Fallback cannot trust cache");
    requests.push(input.user);
    if (input.user === "fallback") return fallback;
    if (input.user === "departed")
      throw Object.assign(new Error("Unknown Member"), { code: 10007 });
    throw Object.assign(new Error("Unavailable"), { code: 503 });
  };
  const results = await fetchGuildMembers(guild as any, [
    "present",
    "fallback",
    "departed",
    "uncertain",
  ]);
  assert(
    requests.join(",") === "fallback,departed,uncertain",
    "Only omitted members use REST"
  );
  const absent = results.get("departed");
  const uncertain = results.get("uncertain");
  assert(
    absent?.status === "fulfilled" && absent.value === null,
    "Explicit 10007 proves departure"
  );
  assert(
    uncertain?.status === "rejected",
    "Transient REST failure remains uncertain"
  );
});

test("Gateway failure falls back without accepting stale cached membership", async () => {
  const guild = new FakeGuild();
  guild.addMember(new FakeGuildMember("cached"));
  guild.members.fetch = async (input: any) => {
    if (Array.isArray(input.user)) throw new Error("Gateway timeout");
    assert(input.force === true, "Must force REST after Gateway failure");
    throw Object.assign(new Error("Unknown Member"), { code: 10007 });
  };
  const results = await fetchGuildMembers(guild as any, ["cached", "absent"]);
  assert(
    [...results.values()].every(
      (r) => r.status === "fulfilled" && r.value === null
    ),
    "Cache is never treated as membership proof"
  );
});

test("Finalisation repairs only changed team roles and game start avoids duplicate writes", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  const oldTeam = TeamCommand.instance;
  const command = new TeamCommand();
  const guild = new FakeGuild();
  const roles = ConfigManager.getConfig().roles;
  const red = guild.addMember(
    new FakeGuildMember("red", [roles.redTeamRole, "unrelated"])
  );
  const blue = guild.addMember(
    new FakeGuildMember("blue", [roles.redTeamRole, "unrelated"])
  );
  game.teams.RED = [{ discordSnowflake: red.id } as any];
  game.teams.BLUE = [{ discordSnowflake: blue.id } as any];
  const writes: string[] = [];
  for (const member of [red, blue]) {
    const add = member.roles.add;
    const remove = member.roles.remove;
    member.roles.add = async (id) => {
      writes.push(member.id + ":add:" + id);
      await add(id);
    };
    member.roles.remove = async (id) => {
      writes.push(member.id + ":remove:" + id);
      await remove(id);
    };
  }
  try {
    const warnings = await (command as any).syncFinalizedTeamRoles(guild);
    assertEqual(warnings.length, 0, "Finalisation succeeds");
    assert(
      writes.join(",") ===
        `blue:remove:${roles.redTeamRole},blue:add:${roles.blueTeamRole}`,
      "Only incorrect member changed"
    );
    assert(
      red.roles.cache.has("unrelated") && blue.roles.cache.has("unrelated"),
      "Unrelated roles preserved"
    );
    writes.length = 0;
    const counts = await assignTeamRolesAfterPicking(guild as any);
    assertEqual(
      writes.length,
      0,
      "Correct roles require no REST writes at start"
    );
    assertEqual(
      counts.avoided,
      4,
      "Both checks for each member avoided requests"
    );
    await blue.roles.cache.add(roles.redTeamRole);
    await blue.roles.cache.remove(roles.blueTeamRole);
    const repaired = await assignTeamRolesAfterPicking(guild as any);
    assertEqual(repaired.changed, 2, "Start still repairs drift");
    assert(
      blue.roles.cache.has(roles.blueTeamRole) &&
        !blue.roles.cache.has(roles.redTeamRole),
      "Team role repaired"
    );
  } finally {
    TeamCommand.instance = oldTeam;
    game.reset();
  }
});

test("Game start moves contiguous teams and checks current voice state without queuing stale moves", async () => {
  const game = GameInstance.getInstance();
  game.reset();
  const guild = new FakeGuild();
  const channels = ConfigManager.getConfig().channels;
  guild.addChannel(new FakeVoiceChannel(channels.redTeamVC, "RED"));
  guild.addChannel(new FakeVoiceChannel(channels.blueTeamVC, "BLUE"));
  const red = ["red0", "red1", "red2", "red3"].map((id) =>
    guild.addMember(new FakeGuildMember(id))
  );
  const blue = ["blue0", "blue1"].map((id) =>
    guild.addMember(new FakeGuildMember(id))
  );
  game.teams.RED = red.map((m) => ({ discordSnowflake: m.id }) as any);
  game.teams.BLUE = blue.map((m) => ({ discordSnowflake: m.id }) as any);
  const order: string[] = [];
  let inFlight = 0;
  for (const member of [...red, ...blue]) {
    member.voice.channelId = channels.teamPickingVC;
    const move = member.voice.setChannel;
    member.voice.setChannel = async (channel) => {
      assertEqual(
        inFlight,
        0,
        "Only one outstanding move in shared REST bucket"
      );
      inFlight++;
      order.push(member.id);
      if (member === red[0]) {
        red[1].voice.channelId = null;
        red[2].voice.channelId = channels.redTeamVC;
      }
      await move(channel);
      inFlight--;
    };
  }
  try {
    const counts = await assignTeamVCAfterPicking(guild as any);
    assert(
      order.join(",") === "red0,red3,blue0,blue1",
      "RED finishes before BLUE and stale moves skipped"
    );
    assertEqual(counts.moved, 4, "Successful moves measured");
    assertEqual(
      counts.skipped,
      2,
      "Disconnected/already moved members measured"
    );
  } finally {
    game.reset();
  }
});
