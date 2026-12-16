import {
  ChannelType,
  OverwriteType,
  PermissionFlagsBits as P,
  PermissionsBitField,
} from "discord.js";
import { ConfigManager } from "../../src/ConfigManager";
import { EventTeamDiscordSync } from "../../src/logic/EventTeamDiscordSync";
import { teamSyncText } from "../../src/commands/EventTeamCommands";
import {
  eventTeamOverwrites,
  parseCheckpoint,
  resourceFields,
} from "../../src/logic/EventTeamDiscordResources";
import { createEventDiscordFixture } from "../framework/eventTeamDiscordFixture";
import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";

function databaseFixture(guildId: string) {
  const event: any = {
    id: "event",
    guildId,
    state: "OPEN",
    teamsConfirmedAt: null,
    draft: null,
    revision: 0,
  };
  const teams: any[] = ["alpha", "beta"].map((id) => ({
    id,
    eventId: event.id,
    name: id === "alpha" ? "Alpha" : "Beta",
    deletedAt: null,
    discordRoleId: null,
    discordTextChannelId: null,
    discordVoiceChannelId: null,
    resourceOperation: null,
  }));
  const signups: any[] = ["a", "b", "c"].map((user) => ({
    id: user,
    discordUserId: user,
    eventId: event.id,
    status: "CONFIRMED",
    teamRoleSyncToken: "initial-" + user,
  }));
  const memberships: any[] = [
    { signupId: "a", teamId: "alpha", kind: "PLAYING_CAPTAIN" },
    { signupId: "b", teamId: "beta", kind: "NON_PLAYING_CAPTAIN" },
    { signupId: "c", teamId: "beta", kind: "PLAYER" },
  ];
  const row = (team: any) => ({
    ...structuredClone(team),
    event: structuredClone(event),
  });
  const signupMatches = (signup: any, where: any): boolean => {
    if (where.OR)
      return where.OR.some((condition: any) =>
        signupMatches(signup, condition)
      );
    if (where.event?.guildId && where.event.guildId !== guildId) return false;
    if (where.eventId && where.eventId !== event.id) return false;
    if (where.id?.in && !where.id.in.includes(signup.id)) return false;
    if (typeof where.id === "string" && where.id !== signup.id) return false;
    if (
      typeof where.teamRoleSyncToken === "string" &&
      signup.teamRoleSyncToken !== where.teamRoleSyncToken
    )
      return false;
    if (where.teamRoleSyncToken?.not === null && !signup.teamRoleSyncToken)
      return false;
    return true;
  };
  const fixture: any = {
    event,
    teams,
    signups,
    memberships,
    failRecord: false,
    currentEventId: event.id,
    confirm: () => {
      event.teamsConfirmedAt = new Date();
      event.draft = event.draft ? { status: "COMPLETED" } : null;
      signups.forEach(
        (signup) => (signup.teamRoleSyncToken = "confirmed-" + signup.id)
      );
    },
    startDraft: () => {
      event.draft = { status: "ACTIVE" };
    },
    finish: () => {
      event.state = "FINISHED";
      signups.forEach(
        (signup) => (signup.teamRoleSyncToken = "finished-" + signup.id)
      );
    },
  };
  const membershipRows = (where: any) => {
    if (
      where.event &&
      (event.state === "FINISHED" ||
        !event.teamsConfirmedAt ||
        where.event.guildId !== guildId)
    )
      return [];
    return memberships
      .filter((membership) => {
        const signup = signups.find((s) => s.id === membership.signupId);
        return (
          (!where.teamId || where.teamId === membership.teamId) &&
          (!where.eventId || where.eventId === event.id) &&
          (!where.signup?.discordUserId ||
            where.signup.discordUserId === signup.discordUserId) &&
          (!where.signup?.status || where.signup.status === signup.status)
        );
      })
      .map((membership) => ({
        ...membership,
        signup: { ...signups.find((s) => s.id === membership.signupId) },
        team: { ...teams.find((t) => t.id === membership.teamId) },
      }));
  };
  const db: any = {
    $transaction: async (work: any) => {
      const snapshot = structuredClone({ event, teams, signups });
      try {
        return await work(db);
      } catch (error) {
        Object.assign(event, snapshot.event);
        teams.splice(0, teams.length, ...snapshot.teams);
        signups.splice(0, signups.length, ...snapshot.signups);
        throw error;
      }
    },
    standaloneEvent: {
      findFirst: async ({ where }: any) =>
        where.guildId === guildId && where.id === event.id
          ? { ...event }
          : null,
      updateMany: async ({ where, data }: any) => {
        if (where.revision !== event.revision) return { count: 0 };
        event.revision += data.revision.increment;
        return { count: 1 };
      },
    },
    eventGuildState: {
      findUnique: async ({ where }: any) =>
        where.guildId === guildId
          ? { currentEventId: fixture.currentEventId }
          : null,
    },
    eventGame: { findMany: async () => [] },
    eventTeam: {
      findMany: async ({ where }: any) =>
        where.event.guildId === guildId ? teams.map(row) : [],
      findFirst: async ({ where }: any) => {
        if (where.id?.not) {
          const duplicate = teams.find(
            (team) =>
              team.id !== where.id.not &&
              where.OR.some((condition: any) =>
                Object.entries(condition).every(
                  ([key, value]) => team[key] === value
                )
              )
          );
          return duplicate ? row(duplicate) : null;
        }
        const team = teams.find(
          (team) =>
            team.id === where.id &&
            (!where.eventId || where.eventId === team.eventId) &&
            (!where.event?.guildId || where.event.guildId === guildId)
        );
        return team ? row(team) : null;
      },
      update: async ({ where, data }: any) => {
        if (
          fixture.failRecord &&
          Object.values(resourceFields).some(
            (field) => typeof data[field] === "string"
          )
        ) {
          fixture.failRecord = false;
          throw new Error("checkpoint commit failed");
        }
        const team = teams.find((t) => t.id === where.id);
        Object.assign(team, structuredClone(data));
        return row(team);
      },
    },
    eventTeamMembership: {
      findMany: async ({ where }: any) => membershipRows(where),
      findFirst: async ({ where }: any) => membershipRows(where)[0] ?? null,
    },
    eventSignup: {
      findMany: async ({ where }: any) =>
        signups
          .filter((signup) => signupMatches(signup, where))
          .map((signup) => ({ ...signup })),
      count: async ({ where }: any) =>
        signups.filter((signup) => signupMatches(signup, where)).length,
      updateMany: async ({ where, data }: any) => {
        const matching = signups.filter((signup) =>
          signupMatches(signup, where)
        );
        matching.forEach((signup) => Object.assign(signup, data));
        return { count: matching.length };
      },
    },
  };
  fixture.db = db;
  return fixture;
}

async function withFixture(
  run: (f: any, d: any, sync: EventTeamDiscordSync) => Promise<void>
) {
  const f = createEventDiscordFixture();
  const d = databaseFixture(f.guildId);
  ["a", "b", "c"].forEach((id) => f.addMember(id, ["unrelated"]));
  const sync = new EventTeamDiscordSync(d.db, f.create);
  try {
    await run(f, d, sync);
  } finally {
    f.restore();
  }
}

function hasRole(f: any, user: string, role: string) {
  return f.memberMap.get(user).roles.cache.has(role);
}

test("event team draft provisions only roles, then confirmation provisions exact channels and assigns both captain kinds", async () => {
  await withFixture(async (f, d, sync) => {
    d.startDraft();
    f.category.permissionOverwrites.cache.set("unrelated", {
      allow: new PermissionsBitField(P.ViewChannel | P.Connect),
    });
    f.beforeCreate = async (request: any) => {
      const team = d.teams.find((team: any) =>
        request.reason.includes(team.id)
      );
      const pending = parseCheckpoint(team.resourceOperation).pending;
      assert(
        pending && request.reason.endsWith(pending.token),
        "intent committed before POST"
      );
    };
    const draft = await sync.ensureDraftRoles(f.client, f.guildId, "event");
    assert(
      draft.complete && !draft.databaseConfirmed,
      "draft roles ready but teams not confirmed"
    );
    assertEqual(f.requests.length, 2, "only two role creations");
    assert(
      f.requests.every((request: any) => request.resource === "role"),
      "no channels before confirmation"
    );
    assert(
      !f.operations.some((operation: string) => operation.startsWith("add:")),
      "no role assignments before confirmation"
    );
    const initialIds = d.teams.map((team: any) => team.discordRoleId);
    d.confirm();
    const confirmed = await sync.sync(f.client, f.guildId, "event");
    assert(
      confirmed.complete && confirmed.databaseConfirmed,
      "confirmed Discord resources and membership complete"
    );
    assertEqual(f.requests.length, 6, "four channels, roles reused");
    assertEqual(
      d.teams.map((team: any) => team.discordRoleId).join(","),
      initialIds.join(","),
      "draft role IDs unchanged"
    );
    for (const request of f.requests.filter(
      (r: any) => r.resource !== "role"
    )) {
      const team = d.teams.find((row: any) => request.reason.includes(row.id));
      const expected = eventTeamOverwrites(
        f.guildId,
        team.discordRoleId,
        ConfigManager.getConfig().roles.organiserRole,
        f.bot.id,
        request.resource
      );
      assertEqual(request.parentId, f.category.id, "existing category used");
      assertEqual(
        request.overwrites.length,
        4,
        "complete explicit overwrite set"
      );
      for (const [index, overwrite] of expected.entries()) {
        assertEqual(
          request.overwrites[index].id,
          overwrite.id,
          "correct target"
        );
        assertEqual(
          request.overwrites[index].type,
          overwrite.type,
          "correct target type"
        );
        assertEqual(
          request.overwrites[index].allow,
          overwrite.allow,
          "exact allow"
        );
        assertEqual(
          request.overwrites[index].deny,
          overwrite.deny,
          "exact deny"
        );
      }
      assert(
        !request.overwrites.some((row: any) => row.id === "unrelated"),
        "category conflict not inherited"
      );
    }
    assert(hasRole(f, "a", initialIds[0]), "playing captain has team role");
    assert(hasRole(f, "b", initialIds[1]), "non-playing captain has team role");
    assert(hasRole(f, "c", initialIds[1]), "player has team role");
    const again = await new EventTeamDiscordSync(d.db, f.create).sync(
      f.client,
      f.guildId,
      "event"
    );
    assert(again.complete, "restart with known resources complete");
    assertEqual(f.requests.length, 6, "restart does not create duplicates");
  });
});

test("event team overwrite policy denies ordinary text viewing and voice connection; administrator bypass is intrinsic", () => {
  const text = eventTeamOverwrites("guild", "team", "organiser", "bot", "text");
  const voice = eventTeamOverwrites(
    "guild",
    "team",
    "organiser",
    "bot",
    "voice"
  );
  assertEqual(
    text[0].type,
    OverwriteType.Role,
    "everyone overwrite targets role"
  );
  assert((text[0].deny & P.ViewChannel) !== 0n, "ordinary text viewing denied");
  assert(
    (voice[0].allow & P.ViewChannel) !== 0n &&
      (voice[0].deny & P.Connect) !== 0n,
    "ordinary voice view but no connect"
  );
  for (const row of [...text.slice(1, 3), ...voice.slice(1, 3)]) {
    assert(
      (row.allow & (P.ManageChannels | P.ManageRoles | P.Administrator)) === 0n,
      "no elevated permissions granted"
    );
  }
  assert(
    new PermissionsBitField(P.Administrator).has(P.ViewChannel),
    "Discord administrator bypass cannot be denied by channel overwrite"
  );
});

test("event team manual confirmation and preflight report category, guild, capacity and hierarchy failures", async () => {
  await withFixture(async (f, d, sync) => {
    const config = ConfigManager.getConfig();
    config.channels.eventCategory = undefined;
    let check = await sync.preflight(f.client, f.guildId, "event");
    assert(
      !check.ok &&
        check.failures.some((issue) => issue.code === "EVENT_CATEGORY"),
      "missing category fails preflight"
    );
    config.channels.eventCategory = f.category.id;
    f.category.type = ChannelType.GuildText;
    check = await sync.preflight(f.client, f.guildId, "event");
    assert(!check.ok, "category must have correct type");
    f.category.type = ChannelType.GuildCategory;
    f.category.guild = { id: "foreign" };
    check = await sync.preflight(f.client, f.guildId, "event");
    assert(!check.ok, "foreign category denied");
    f.category.guild = f.guild;
    f.client.guilds.fetch = async () => ({ id: "foreign" });
    check = await sync.preflight(f.client, f.guildId, "event");
    assert(
      check.failures.some((issue) => issue.code === "WRONG_GUILD"),
      "wrong guild explicit"
    );
    f.client.guilds.fetch = async () => f.guild;
    for (let i = 0; i < 48; i++)
      f.addChannel("child-" + i, ChannelType.GuildText, f.category.id);
    check = await sync.preflight(f.client, f.guildId, "event");
    assert(
      check.failures.some((issue) => issue.code === "CATEGORY_LIMIT"),
      "category capacity checked for four channels"
    );
    for (let i = 0; i < 48; i++) f.channelMap.delete("child-" + i);
    for (let i = 0; i < 498; i++)
      f.addChannel("server-channel-" + i, ChannelType.GuildText, null);
    check = await sync.preflight(f.client, f.guildId, "event");
    assert(
      check.failures.some((issue) => issue.code === "CHANNEL_LIMIT"),
      "server channel capacity checked"
    );
    for (let i = 0; i < 498; i++) f.channelMap.delete("server-channel-" + i);
    const organiserId = config.roles.organiserRole;
    config.roles.organiserRole = "missing-organiser";
    check = await sync.preflight(f.client, f.guildId, "event");
    assert(
      check.failures.some((issue) => issue.code === "ORGANISER_ROLE"),
      "organiser role required"
    );
    config.roles.organiserRole = organiserId;
    for (let i = 0; i < 248; i++) f.addRole("limit-role-" + i);
    check = await sync.preflight(f.client, f.guildId, "event");
    assert(
      check.failures.some((issue) => issue.code === "ROLE_LIMIT"),
      "role capacity checked"
    );
    for (let i = 0; i < 248; i++) f.roleMap.delete("limit-role-" + i);
    f.permissions.remove(P.Administrator, P.ManageRoles);
    check = await sync.preflight(f.client, f.guildId, "event");
    assert(
      check.failures.some((issue) => issue.code === "BOT_PERMISSIONS"),
      "permission capability checked"
    );
    f.permissions.add(P.Administrator, P.ManageRoles);
    d.confirm();
    assert(
      (await sync.sync(f.client, f.guildId, "event")).complete,
      "manual confirmation creates all resources"
    );
    const role = f.roleMap.get(d.teams[0].discordRoleId);
    role.position = 101;
    check = await sync.preflight(f.client, f.guildId, "event");
    assert(
      check.failures.some(
        (issue) =>
          issue.code === "UNSAFE_ROLE" && issue.message.includes("highest role")
      ),
      "role hierarchy checked and diagnosed"
    );
    role.position = 1;
    role.permissions.add(P.Administrator);
    const unsafe = await sync.sync(f.client, f.guildId, "event");
    assert(
      unsafe.failures.some(
        (issue) =>
          issue.code === "UNSAFE_ROLE" &&
          issue.message.includes("server-wide permissions")
      ),
      "server permissions diagnosed"
    );
    assert(
      !unsafe.complete && hasRole(f, "a", role.id),
      "unsafe role reported without automatic removal"
    );
    role.permissions.remove(P.Administrator);
    const unrelated = f.addChannel(
      "unrelated-room",
      ChannelType.GuildText,
      null
    );
    unrelated.permissionOverwrites.cache.set(role.id, {
      id: role.id,
      type: OverwriteType.Role,
      allow: new PermissionsBitField(P.ViewChannel),
      deny: new PermissionsBitField(),
    });
    check = await sync.preflight(f.client, f.guildId, "event");
    assert(
      !check.failures.some((issue) => issue.code === "UNSAFE_ROLE"),
      "unrelated channel overrides do not block team sync"
    );
    const syncedWithUnrelatedOverride = await sync.sync(
      f.client,
      f.guildId,
      "event"
    );
    assert(
      syncedWithUnrelatedOverride.complete,
      "team sync completes with unrelated role overrides"
    );
    assert(
      unrelated.permissionOverwrites.cache.has(role.id),
      "team sync leaves unrelated channel access unchanged"
    );
  });
});

test("event team definite and ambiguous creation errors retain independent progress and recover exact audit evidence", async () => {
  await withFixture(async (f, d, sync) => {
    d.confirm();
    let rejected = false;
    f.beforeCreate = async (request: any) => {
      if (
        !rejected &&
        request.resource === "text" &&
        request.reason.includes("alpha")
      ) {
        rejected = true;
        throw { code: 50013, status: 403 };
      }
    };
    const partial = await sync.sync(f.client, f.guildId, "event");
    assert(
      !partial.complete &&
        partial.databaseConfirmed &&
        partial.failures.some((issue) => issue.code === "CREATE_REJECTED"),
      "definitive partial failure reported"
    );
    assert(
      !parseCheckpoint(d.teams[0].resourceOperation).pending,
      "definite rejection clears intent"
    );
    assert(
      d.teams[1].discordVoiceChannelId &&
        hasRole(f, "b", d.teams[1].discordRoleId),
      "unaffected team provisioned"
    );
    f.beforeCreate = undefined;
    let lost = false;
    f.afterCreate = async (request: any) => {
      if (!lost && request.resource === "text") {
        lost = true;
        throw new Error("lost response");
      }
    };
    const ambiguous = await sync.sync(f.client, f.guildId, "event");
    assert(
      !ambiguous.complete && ambiguous.uncertainOperations.length === 1,
      "ambiguous creation blocked"
    );
    const pending = parseCheckpoint(d.teams[0].resourceOperation).pending!;
    const exact = f.audit.find((entry: any) =>
      entry.reason.endsWith(pending.token)
    ).targetId;
    const before = f.requests.length;
    f.permissions.remove(P.Administrator, P.ViewAuditLog);
    const noEvidence = await new EventTeamDiscordSync(d.db, f.create).sync(
      f.client,
      f.guildId,
      "event"
    );
    assert(
      !noEvidence.complete && noEvidence.uncertainOperations.length === 1,
      "no audit evidence keeps operation blocked"
    );
    assertEqual(f.requests.length, before, "uncertain POST not retried");
    f.permissions.add(P.ViewAuditLog, P.Administrator);
    let wrongRejected = false;
    try {
      await sync.repair(f.client, f.guildId, "event", "alpha", {
        token: pending.token,
        action: "recover",
        resourceId: "unrelated",
      });
    } catch {
      wrongRejected = true;
    }
    assert(wrongRejected, "cannot adopt arbitrary ID");
    f.afterCreate = undefined;
    const repaired = await sync.repair(f.client, f.guildId, "event", "alpha", {
      token: pending.token,
      action: "recover",
      resourceId: exact,
    });
    assert(repaired.complete, "verified recovery finishes provisioning");
    assertEqual(
      d.teams[0].discordTextChannelId,
      exact,
      "exact resource recovered, not duplicated"
    );
  });
});

test("event team database checkpoint failure and restart audit recovery do not duplicate known resources", async () => {
  await withFixture(async (f, d, sync) => {
    d.startDraft();
    d.failRecord = true;
    const failed = await sync.ensureDraftRoles(f.client, f.guildId, "event");
    assert(
      !failed.complete && failed.uncertainOperations.length === 1,
      "DB failure retains intent"
    );
    assertEqual(d.teams[0].discordRoleId, null, "failed write not invented");
    const original = f.audit[0].targetId;
    const count = f.requests.length;
    const recovered = await new EventTeamDiscordSync(
      d.db,
      f.create
    ).ensureDraftRoles(f.client, f.guildId, "event");
    assert(recovered.complete, "restart recovers durable checkpoint");
    assertEqual(d.teams[0].discordRoleId, original, "exact created role saved");
    assertEqual(f.requests.length, count, "no repeated creation");
  });
});

test("event team explicit investigated retry clears only the exact unresolved operation", async () => {
  await withFixture(async (f, d, sync) => {
    d.startDraft();
    f.beforeCreate = async (request: any) => {
      if (request.reason.includes("alpha"))
        throw new Error("unknown transport failure");
    };
    await sync.ensureDraftRoles(f.client, f.guildId, "event");
    const token = parseCheckpoint(d.teams[0].resourceOperation).pending!.token;
    const count = f.requests.length;
    await sync.ensureDraftRoles(f.client, f.guildId, "event");
    assertEqual(
      f.requests.length,
      count,
      "no automatic retry without evidence"
    );
    let rejected = false;
    try {
      await sync.repair(f.client, f.guildId, "event", "alpha", {
        token: "stale",
        action: "retry",
        investigated: true,
      });
    } catch {
      rejected = true;
    }
    assert(rejected, "stale token denied");
    f.permissions.remove(P.Administrator, P.ViewAuditLog);
    rejected = false;
    try {
      await sync.repair(f.client, f.guildId, "event", "alpha", {
        token,
        action: "retry",
        investigated: true,
      });
    } catch {
      rejected = true;
    }
    assert(
      rejected,
      "missing audit permission must not authorise another POST"
    );
    assertEqual(
      parseCheckpoint(d.teams[0].resourceOperation).pending!.token,
      token,
      "uncertain operation retained"
    );
    assertEqual(
      f.requests.length,
      count,
      "no retry when audit evidence cannot be read"
    );
    f.permissions.add(P.ViewAuditLog);
    f.beforeCreate = undefined;
    const repaired = await sync.repair(f.client, f.guildId, "event", "alpha", {
      token,
      action: "retry",
      investigated: true,
    });
    assert(repaired.complete, "explicit investigated retry works");
    assertEqual(f.requests.length, count + 1, "exactly one new POST");
    assert(
      !f.requests.at(-1).reason.endsWith(token),
      "retry has a fresh operation token"
    );
  });
});

test("event team rename, missing resource recreation, transfer, withdrawal and rejoin preserve unrelated roles", async () => {
  await withFixture(async (f, d, sync) => {
    d.confirm();
    assert(
      (await sync.sync(f.client, f.guildId, "event")).complete,
      "initial provisioning"
    );
    const [alpha, beta] = d.teams;
    const original = alpha.discordRoleId;
    const role = f.roleMap.get(original);
    const text = f.channelMap.get(alpha.discordTextChannelId);
    role.name = "Custom role";
    role.color = 1234;
    text.name = "custom-room";
    text.topic = "custom topic";
    assert(
      (await sync.sync(f.client, f.guildId, "event")).complete,
      "ordinary sync preserves cosmetics"
    );
    assertEqual(role.name, "Custom role", "cosmetic role rename preserved");
    assertEqual(text.name, "custom-room", "cosmetic channel rename preserved");
    text.permissionOverwrites.cache.set("unrelated", {
      id: "unrelated",
      type: OverwriteType.Role,
      allow: new PermissionsBitField(P.ViewChannel),
      deny: new PermissionsBitField(),
    });
    assert(
      (await sync.sync(f.client, f.guildId, "event")).complete,
      "permission drift repaired"
    );
    assert(
      !text.permissionOverwrites.cache.has("unrelated"),
      "unrelated channel grant removed"
    );
    alpha.name = "New Alpha";
    assert(
      (await sync.sync(f.client, f.guildId, "event")).complete,
      "explicit team rename"
    );
    assertEqual(role.name, "New Alpha", "role name updated");
    assertEqual(text.name, "new-alpha", "text name updated");
    assertEqual(
      f.channelMap.get(alpha.discordVoiceChannelId).name,
      "New Alpha",
      "voice name updated"
    );
    assertEqual(role.color, 1234, "role colour preserved");
    assertEqual(text.topic, "custom topic", "channel topic preserved");
    const oldText = alpha.discordTextChannelId;
    f.channelMap.delete(oldText);
    await sync.sync(f.client, f.guildId, "event");
    assert(alpha.discordTextChannelId !== oldText, "deleted channel recreated");
    f.roleMap.delete(original);
    f.memberMap.get("a").roles.cache.delete(original);
    assert(
      (await sync.sync(f.client, f.guildId, "event")).complete,
      "deleted role recreated and membership restored"
    );
    assert(
      alpha.discordRoleId !== original && hasRole(f, "a", alpha.discordRoleId),
      "new role linked and assigned"
    );
    d.memberships.find((m: any) => m.signupId === "c").teamId = "alpha";
    d.signups[2].teamRoleSyncToken = "transfer";
    const operations = f.operations.length;
    const held = await sync.sync(f.client, f.guildId, "event");
    const changes = f.operations.slice(operations);
    assert(
      !held.complete &&
        held.failures.some(
          (issue) => issue.code === "MEMBERSHIP_REVOCATION_HELD"
        ) &&
        d.signups[2].teamRoleSyncToken === "transfer",
      "transfer remains pending for manual role removal"
    );
    assert(
      !changes.some((change: string) => change.startsWith("remove:c:")) &&
        !hasRole(f, "c", alpha.discordRoleId) &&
        hasRole(f, "c", beta.discordRoleId),
      "no automatic removal or conflicting grant"
    );
    f.memberMap.get("c").roles.cache.delete(beta.discordRoleId);
    assert(
      (await sync.sync(f.client, f.guildId, "event")).complete &&
        hasRole(f, "c", alpha.discordRoleId),
      "manual revocation permits the queued grant"
    );
    assert(hasRole(f, "c", "unrelated"), "unrelated role preserved");
    d.signups[2].status = "WITHDRAWN";
    d.signups[2].teamRoleSyncToken = "withdraw";
    const withdrawal = await sync.sync(f.client, f.guildId, "event");
    assert(
      !withdrawal.complete &&
        hasRole(f, "c", alpha.discordRoleId) &&
        d.signups[2].teamRoleSyncToken === "withdraw",
      "withdrawal is held until manually reconciled"
    );
    f.memberMap.get("c").roles.cache.delete(alpha.discordRoleId);
    f.missingMembers.add("a");
    d.signups[0].teamRoleSyncToken = "missing";
    await sync.sync(f.client, f.guildId, "event");
    assertEqual(
      d.signups[0].teamRoleSyncToken,
      null,
      "definitive absence acknowledged"
    );
    f.missingMembers.delete("a");
    f.addMember("a", ["unrelated"]);
    d.signups[0].teamRoleSyncToken = "rejoin";
    await sync.sync(f.client, f.guildId, "event");
    assert(hasRole(f, "a", alpha.discordRoleId), "returning member restored");
  });
});

test("event team reconciliation preserves manual roles and restored roles across repeated passes", async () => {
  await withFixture(async (f, d, sync) => {
    d.confirm();
    assert(
      (await sync.sync(f.client, f.guildId, "event")).complete,
      "initial provisioning"
    );
    const roleId = d.teams[0].discordRoleId;
    f.addMember("manual", [roleId, "unrelated"]);
    for (let i = 0; i < 100; i++) f.addMember("manual-" + i, [roleId]);
    Object.defineProperty(f.roleMap.get(roleId), "members", {
      get: () => {
        throw new Error("Reconciliation must not enumerate role holders");
      },
    });
    d.event.teamsConfirmedAt = null;
    const before = f.operations.length;
    for (let pass = 0; pass < 2; pass++) {
      const result = await sync.sync(f.client, f.guildId, "event", true);
      assert(
        result.complete &&
          !result.databaseConfirmed &&
          result.failures.length === 0,
        "unconfirmed roster is not a reason to revoke roles"
      );
      assert(hasRole(f, "manual", roleId), "manual role preserved");
      assert(hasRole(f, "a", roleId), "existing assigned role preserved");
    }
    d.confirm();
    const savedMemberships = d.memberships.splice(0);
    d.signups.forEach((signup: { teamRoleSyncToken: string | null }) => {
      signup.teamRoleSyncToken = null;
    });
    const empty = await sync.sync(f.client, f.guildId, "event", true);
    assert(empty.complete, "an empty confirmed roster never sweeps roles");
    d.memberships.push(...savedMemberships);
    d.confirm();
    d.currentEventId = null;
    const unknown = await sync.sync(f.client, f.guildId);
    assert(
      !unknown.complete &&
        unknown.failures.some(
          (issue) => issue.code === "MEMBERSHIP_AUTHORITY_UNKNOWN"
        ) &&
        !!d.signups[0].teamRoleSyncToken,
      "missing authority preserves pending work"
    );
    d.currentEventId = "event";
    f.roleMap.get(roleId).permissions.add(P.Administrator);
    const blocked = await sync.sync(f.client, f.guildId, "event", true);
    assert(
      !blocked.complete &&
        blocked.failures.some((issue) => issue.code === "MEMBERSHIP_PENDING") &&
        !blocked.failures.some(
          (issue) => issue.code === "MEMBERSHIP_REVOCATION_HELD"
        ),
      "failed readiness is not classified as a role conflict"
    );
    assert(
      !f.operations
        .slice(before)
        .some((change: string) => change.startsWith("remove:")),
      "no member-role deletion across retries"
    );
    for (let i = 0; i < 100; i++)
      assert(hasRole(f, "manual-" + i, roleId), "manual holder preserved");
  });
});

test("manual allied channels and role overrides do not block roster restoration", async () => {
  await withFixture(async (f, d, sync) => {
    d.confirm();
    assert(
      (await sync.sync(f.client, f.guildId, "event")).complete,
      "initial provisioning"
    );
    const [alpha, beta] = d.teams;
    const roles = [alpha.discordRoleId, beta.discordRoleId];
    const grants = roles.map((id) => ({
      id,
      type: OverwriteType.Role,
      allow: P.ViewChannel | P.SendMessages | P.Connect | P.Speak,
      deny: 0n,
    }));
    const text = f.addChannel(
      "manual-allied-text",
      ChannelType.GuildText,
      null,
      "alpha-beta",
      grants
    );
    const voice = f.addChannel(
      "manual-allied-voice",
      ChannelType.GuildVoice,
      null,
      "alpha + beta",
      grants
    );
    f.memberMap.get("a").roles.cache.delete(roles[0]);
    f.memberMap.get("b").roles.cache.delete(roles[1]);
    const before = f.operations.length;
    assert(
      (await sync.sync(f.client, f.guildId, "event", true)).complete,
      "ordinary shared channel grants do not block restoration"
    );
    assert(hasRole(f, "a", roles[0]), "first team restored");
    assert(hasRole(f, "b", roles[1]), "second team restored");
    assertEqual(
      f.operations.slice(before).sort().join(","),
      [`add:a:${roles[0]}`, `add:b:${roles[1]}`].sort().join(","),
      "only missing member roles changed"
    );
    assertEqual(
      text.permissionOverwrites.cache.size,
      2,
      "manual text preserved"
    );
    assertEqual(
      voice.permissionOverwrites.cache.size,
      2,
      "manual voice preserved"
    );
    voice.permissionOverwrites.cache.get(roles[0]).allow.add(P.ManageChannels);
    f.memberMap.get("a").roles.cache.delete(roles[0]);
    const restored = await sync.sync(f.client, f.guildId, "event", true);
    assert(
      restored.complete && hasRole(f, "a", roles[0]),
      "unrelated channel grants do not block team role restoration"
    );
    assert(
      voice.permissionOverwrites.cache
        .get(roles[0])
        .allow.has(P.ManageChannels),
      "team sync leaves unrelated channel permissions unchanged"
    );
  });
});

test("explicit event team sync restores missing roles even for uncached members", async () => {
  await withFixture(async (f, d, sync) => {
    d.confirm();
    assert(
      (await sync.sync(f.client, f.guildId, "event")).complete,
      "initial provisioning"
    );
    const [alpha, beta] = d.teams;
    f.memberMap.get("a").roles.cache.delete(alpha.discordRoleId);
    f.memberMap.get("b").roles.cache.delete(beta.discordRoleId);
    f.addMember("manual", [alpha.discordRoleId, "unrelated"]);
    f.guild.members.cache = f.memberMap.filter(
      (member: { id: string }) => member.id !== "a" && member.id !== "b"
    );
    const before = f.operations.length;
    await sync.sync(f.client, f.guildId, "event");
    assert(
      !hasRole(f, "a", alpha.discordRoleId),
      "uncached drift not observed"
    );
    const restored = await sync.sync(f.client, f.guildId, "event", true);
    assert(restored.complete, "full roster verified after restoration");
    assertEqual(restored.rosterVerification?.verified, 3, "all three verified");
    assertEqual(
      restored.rosterVerification?.expected,
      3,
      "only saved assignments counted"
    );
    const reportText = teamSyncText(restored, true);
    assert(
      reportText.includes("Alpha: 1/1") && reportText.includes("Beta: 2/2"),
      "command reports each team's coverage"
    );
    assert(hasRole(f, "a", alpha.discordRoleId), "uncached captain restored");
    assert(hasRole(f, "b", beta.discordRoleId), "uncached captain restored");
    assert(hasRole(f, "manual", alpha.discordRoleId), "manual role preserved");
    assert(
      !f.operations
        .slice(before)
        .some((change: string) => change.startsWith("remove:")),
      "restoration never removes member roles"
    );
    const after = f.operations.length;
    await sync.sync(f.client, f.guildId, "event", true);
    assertEqual(
      f.operations.length,
      after,
      "repeated restoration is idempotent"
    );
  });
});

test("explicit sync verifies Discord readback rather than trusting role-add acknowledgement", async () => {
  await withFixture(async (f, d, sync) => {
    d.confirm();
    await sync.sync(f.client, f.guildId, "event");
    const roleId = d.teams[0].discordRoleId;
    const a = f.memberMap.get("a");
    a.roles.cache.delete(roleId);
    const originalAdd = a.roles.add;
    a.roles.add = async () => {};
    const result = await sync.sync(f.client, f.guildId, "event", true);
    assert(!result.complete, "acknowledged but missing role is not success");
    assertEqual(result.rosterVerification?.expected, 3, "saved roster counted");
    assertEqual(
      result.rosterVerification?.verified,
      2,
      "only observed roles counted"
    );
    assertEqual(result.rosterVerification?.missing, 1, "missing role reported");
    assert(
      teamSyncText(result, true).includes("2/3 saved assignments"),
      "command reports verified coverage"
    );
    assert(
      !teamSyncText(result, true).includes(
        "Team roles and channels are up to date."
      ),
      "partial verification cannot claim success"
    );
    a.roles.add = originalAdd;
    f.missingMembers.add("b");
    const absent = await sync.sync(f.client, f.guildId, "event", true);
    assert(!absent.complete, "departed member not counted as verified");
    assertEqual(
      absent.rosterVerification?.absent,
      1,
      "confirmed absent member counted"
    );
    f.missingMembers.delete("b");
    const originalFetch = f.guild.members.fetch;
    let fetches = 0;
    f.guild.members.fetch = async (options: { user: string | string[] }) => {
      if (++fetches >= 2) throw new Error("Discord unavailable");
      return originalFetch(options);
    };
    const unknown = await sync.sync(f.client, f.guildId, "event", true);
    assert(!unknown.complete, "failed readback cannot claim success");
    assertEqual(
      unknown.rosterVerification?.unknown,
      3,
      "unverified members counted"
    );
    f.guild.members.fetch = originalFetch;
    fetches = 0;
    f.guild.members.fetch = async (options: { user: string | string[] }) => {
      if (++fetches === 2) d.event.revision++;
      return originalFetch(options);
    };
    const changed = await sync.sync(f.client, f.guildId, "event", true);
    assert(!changed.complete, "changed roster revision prevents success");
    assert(!changed.rosterVerification, "unstable snapshot is not published");
    assert(
      changed.failures.some(
        (issue) => issue.code === "ROSTER_VERIFICATION_FAILED"
      ),
      "retry requested when authority changes"
    );
    f.guild.members.fetch = originalFetch;
    const final = await sync.sync(f.client, f.guildId, "event", true);
    assert(final.complete, "all verified after retry");
    assertEqual(final.rosterVerification?.verified, 3, "all roles read back");
    assert(
      teamSyncText(final, true).includes("3/3 saved assignments"),
      "success reports actual role coverage"
    );
  });
});

test("event team membership token changed during Discord request remains pending", async () => {
  await withFixture(async (f, d, sync) => {
    d.confirm();
    f.onRoleChange = async (user: string, _role: string, operation: string) => {
      if (user === "a" && operation === "add") {
        d.signups[0].status = "WITHDRAWN";
        d.signups[0].teamRoleSyncToken = "new-withdrawal";
      }
    };
    const pending = await sync.sync(f.client, f.guildId, "event");
    assert(
      !pending.complete && d.signups[0].teamRoleSyncToken === "new-withdrawal",
      "newer token survives"
    );
    f.onRoleChange = undefined;
    const retry = await sync.sync(f.client, f.guildId, "event");
    assert(
      !retry.complete &&
        hasRole(f, "a", d.teams[0].discordRoleId) &&
        d.signups[0].teamRoleSyncToken === "new-withdrawal",
      "next pass holds revocation and preserves the newer token"
    );
  });
});

test("terminal cleanup preserves roles still used by other channels or carrying elevated permissions", async () => {
  await withFixture(async (f, d, sync) => {
    d.confirm();
    await sync.sync(f.client, f.guildId, "event");
    const [alpha, beta] = d.teams;
    const roleId = alpha.discordRoleId;
    const elevated = f.roleMap.get(beta.discordRoleId);
    elevated.permissions.add(P.Administrator);
    const shared = f.addChannel(
      "manual-room",
      ChannelType.GuildText,
      null,
      "manual-room",
      [{ id: roleId, type: OverwriteType.Role, allow: P.ViewChannel, deny: 0n }]
    );
    d.finish();
    const held = await sync.sync(f.client, f.guildId, "event");
    assert(
      !held.complete &&
        held.failures.some((issue) => issue.code === "ROLE_CLEANUP_HELD"),
      "explicit finish still holds a repurposed role"
    );
    assert(hasRole(f, "a", roleId), "shared role and member access preserved");
    assert(hasRole(f, "b", elevated.id), "elevated role preserved");
    assert(f.channelMap.has(shared.id), "manual room preserved");
    shared.permissionOverwrites.cache.delete(roleId);
    elevated.permissions.remove(P.Administrator);
    const settled = await sync.sync(f.client, f.guildId, "event");
    assert(settled.complete, "safe explicit cleanup can resume");
    assert(!f.roleMap.has(roleId), "owned role removed after review");
    assert(!f.roleMap.has(elevated.id), "safe owned role removed");
  });
});

test("event team finish and deletion reconcile in-flight resource outcomes; cleanup retries exact IDs", async () => {
  await withFixture(async (f, d, sync) => {
    d.confirm();
    f.afterCreate = async (request: any) => {
      if (request.resource === "text") d.finish();
    };
    await sync.sync(f.client, f.guildId, "event");
    assert(
      d.teams.every(
        (team: any) =>
          !team.discordRoleId &&
          !team.discordTextChannelId &&
          !team.discordVoiceChannelId
      ),
      "returned resource recorded and cleaned even when event finishes during POST"
    );
    assert(f.channelMap.has(f.category.id), "category preserved");
  });
  await withFixture(async (f, d, sync) => {
    d.confirm();
    await sync.sync(f.client, f.guildId, "event");
    const team = d.teams[0];
    const textId = team.discordTextChannelId;
    const voiceId = team.discordVoiceChannelId;
    const roleId = team.discordRoleId;
    f.failDelete.add(textId);
    team.deletedAt = new Date();
    let cleanup = await sync.sync(f.client, f.guildId, "event");
    assert(
      !cleanup.complete && team.discordTextChannelId === textId,
      "failed deletion remains pending"
    );
    assert(
      !f.channelMap.has(voiceId) && !f.roleMap.has(roleId),
      "other owned resources cleaned independently"
    );
    f.failDelete.delete(textId);
    cleanup = await sync.sync(f.client, f.guildId, "event");
    assert(
      cleanup.complete && team.discordTextChannelId === null,
      "cleanup retried and IDs cleared"
    );
    assert(
      f.channelMap.has(f.category.id) && f.roleMap.has("unrelated"),
      "unrelated resources and category preserved"
    );
    assertEqual(d.teams.length, 2, "historical team records retained");
  });
});
