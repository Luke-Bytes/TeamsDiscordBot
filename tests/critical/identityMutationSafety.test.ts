import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import {
  createChatInputInteraction,
  createControlInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import UsernameCommand from "../../src/commands/UsernameCommand";
import { ConfigManager } from "../../src/ConfigManager";
import { MojangAPI } from "../../src/api/MojangAPI";
import { prismaClient } from "../../src/database/prismaClient";
import { RegistrationIdentity } from "../../src/database/RegistrationIdentity";

const oldUUID = "a".repeat(32);
const newUUID = "b".repeat(32);

function identityFixture() {
  const db = prismaClient as any;
  const player = db.player;
  const prior = {
    lookup: MojangAPI.lookupUsername,
    reverse: MojangAPI.uuidToUsername,
    transaction: db.$transaction,
    signupFindMany: db.eventSignup.findMany,
    findUnique: player.findUnique,
    findMany: player.findMany,
    findRaw: player.findRaw,
    updateMany: player.updateMany,
  };
  const owner = {
    id: "owner-1",
    discordSnowflake: "owner-discord",
    primaryMinecraftAccount: oldUUID,
    latestIGN: "OldName",
    minecraftAccounts: ["OldName"],
  };
  let updates = 0;
  let conflict = false;
  let unavailable = false;
  let sameAccount = false;
  const guild = new FakeGuild() as any;
  const role = ConfigManager.getConfig().roles.organiserRole;
  const organiser = new FakeGuildMember("organiser", [role]);
  const outsider = new FakeGuildMember("outsider");
  guild.addMember(organiser);
  guild.addMember(outsider);
  const opts = { guild, channelId: "channel", member: organiser };
  const command = new UsernameCommand();
  MojangAPI.lookupUsername = async (_name, fresh) => {
    assert(fresh === true, "correction bypasses cached name mappings");
    return unavailable
      ? { status: "unavailable" }
      : { status: "found", uuid: sameAccount ? oldUUID : newUUID };
  };
  MojangAPI.uuidToUsername = async (_uuid, fresh) => {
    assert(fresh === true, "correction verifies current profile");
    return unavailable ? null : "NewName";
  };
  db.$transaction = async (fn: any) => fn(db);
  db.eventSignup.findMany = async () => [];
  player.findMany = async () => [{ ...owner }];
  player.findUnique = async () => ({ ...owner });
  player.findRaw = async ({ filter }: any) => {
    assertEqual(filter._id.$ne, owner.id, "ownership excludes same player");
    return conflict &&
      filter.$or[0].primaryMinecraftAccount.$regex.includes(newUUID)
      ? [{ _id: "other-player" }]
      : [];
  };
  player.updateMany = async ({ where, data }: any) => {
    if (
      where.id !== owner.id ||
      where.primaryMinecraftAccount !== owner.primaryMinecraftAccount
    )
      return { count: 0 };
    Object.assign(owner, data);
    updates++;
    return { count: 1 };
  };
  const preview = async (author = organiser) => {
    const i = createChatInputInteraction(author.id, {
      ...opts,
      member: author,
      subcommand: "update",
      strings: { oldusername: "OldName", newusername: "NewName" },
    });
    await command.execute(i);
    return i;
  };
  const confirm = async (
    previewed: Awaited<ReturnType<typeof preview>>,
    author = organiser
  ) => {
    const payload = previewed.replies.find(
      (r) => r.payload?.components?.length
    )?.payload;
    assert(payload, "preview includes target-bound confirmation");
    const token = payload.components[0].components[0].data.custom_id;
    const i = createControlInteraction("button", token, author.id, {
      ...opts,
      member: author,
    });
    await command.handleButtonPress(i);
    return i;
  };
  return {
    owner,
    organiser,
    outsider,
    role,
    preview,
    confirm,
    updates: () => updates,
    conflict: () => {
      conflict = true;
    },
    unavailable: () => {
      unavailable = true;
    },
    sameAccount: () => {
      sameAccount = true;
    },
    restore() {
      MojangAPI.lookupUsername = prior.lookup;
      MojangAPI.uuidToUsername = prior.reverse;
      db.$transaction = prior.transaction;
      db.eventSignup.findMany = prior.signupFindMany;
      player.findUnique = prior.findUnique;
      player.findMany = prior.findMany;
      player.findRaw = prior.findRaw;
      player.updateMany = prior.updateMany;
    },
  };
}
const output = (i: { replies: any[] }) =>
  i.replies
    .map((r) =>
      typeof r.payload === "string" ? r.payload : r.payload?.content
    )
    .join(" ");

test("username update refuses mixed-case historical UUID claims", async () => {
  const f = identityFixture();
  try {
    f.conflict();
    const i = await f.preview();
    assert(/already linked/.test(output(i)), "ownership rejection is explicit");
    assertEqual(f.updates(), 0, "no mutation on conflict");
  } finally {
    f.restore();
  }
});

test("username update refreshes the same account without correction confirmation", async () => {
  const f = identityFixture();
  try {
    f.sameAccount();
    await f.preview();
    assertEqual(f.updates(), 1, "name-only change committed");
    assertEqual(
      f.owner.primaryMinecraftAccount,
      oldUUID,
      "UUID remains unchanged"
    );
    assertEqual(f.owner.latestIGN, "NewName", "verified current name saved");
    assert(f.owner.minecraftAccounts.includes("OldName"), "history retained");
  } finally {
    f.restore();
  }
});

test("identity lookup outage never reaches conditional identity mutation", async () => {
  const f = identityFixture();
  try {
    f.unavailable();
    assert(/unavailable/.test(output(await f.preview())), "outage reported");
    assertEqual(f.updates(), 0, "outage cannot authorise a correction");
  } finally {
    f.restore();
  }
});

test("account correction requires the original authorised organiser and single-use confirmation", async () => {
  const f = identityFixture();
  try {
    await f.preview(f.outsider);
    assertEqual(f.updates(), 0, "unauthorised preview cannot mutate");
    const i = await f.preview();
    assertEqual(f.updates(), 0, "preview cannot mutate");
    await f.confirm(i, f.outsider);
    assertEqual(f.updates(), 0, "foreign click cannot mutate");
    await f.confirm(i);
    assertEqual(f.updates(), 1, "authorised confirmation changes the account");
    assertEqual(f.owner.primaryMinecraftAccount, newUUID, "new UUID saved");
    assert(
      f.owner.minecraftAccounts.includes(oldUUID),
      "old UUID retained as historical claim"
    );
    await f.confirm(i);
    assertEqual(f.updates(), 1, "replayed confirmation cannot mutate");
  } finally {
    f.restore();
  }
});

test("account correction rechecks permission, ownership and stale identity", async () => {
  const f = identityFixture();
  try {
    const i = await f.preview();
    await f.organiser.roles.cache.remove(f.role);
    await f.confirm(i);
    assertEqual(f.updates(), 0, "role loss blocks confirmation");
    await f.organiser.roles.cache.add(f.role);
    const j = await f.preview();
    f.owner.latestIGN = "Changed";
    assert(
      /stored identity changed/i.test(output(await f.confirm(j))),
      "stale confirmation rejected"
    );
    assertEqual(f.updates(), 0, "stale confirmation cannot mutate");
    const k = await f.preview();
    f.conflict();
    assert(
      /already linked/.test(output(await f.confirm(k))),
      "late claim rechecked"
    );
    assertEqual(f.updates(), 0, "late ownership conflict cannot mutate");
  } finally {
    f.restore();
  }
});

test("identity observation high-water mark survives a newer no-op", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const old = RegistrationIdentity.observe(
    "observation-user",
    async (accept) => {
      await gate;
      return RegistrationIdentity.serializeMutation(async () => accept());
    }
  );
  try {
    const newer = await RegistrationIdentity.observe(
      "observation-user",
      async (accept) =>
        RegistrationIdentity.serializeMutation(async () => accept())
    );
    assert(newer, "newer observation accepted even without a write");
  } finally {
    release();
  }
  assertEqual(await old, false, "delayed older rename is fenced");
  assert(
    await RegistrationIdentity.observe("observation-user", async (accept) =>
      RegistrationIdentity.serializeMutation(async () => accept())
    ),
    "completed observations are cleaned up"
  );
});
