import { EventService, eventService } from "../../src/logic/EventService";
import EventCommand from "../../src/commands/EventCommand";
import { PermissionsUtil } from "../../src/util/PermissionsUtil";
import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";

test("manual event promotion targets a reserve after closure without changing the queue or form", async () => {
  const event = {
    id: "event",
    guildId: "guild",
    state: "CLOSED",
    revision: 0,
    capacity: null as number | null,
    signupDeadline: new Date(0),
  };
  const rows: any[] = [
    { id: "first", discordUserId: "first", status: "RESERVE" },
    {
      id: "second",
      discordUserId: "second",
      status: "RESERVE",
      answers: { q: "answer" },
      draftDisclosureVersion: 1,
      queuedAt: new Date(2),
    },
    { id: "withdrawn", discordUserId: "withdrawn", status: "WITHDRAWN" },
    { id: "third", discordUserId: "third", status: "RESERVE" },
    { id: "fourth", discordUserId: "fourth", status: "RESERVE" },
  ];
  const db: any = {
    standaloneEvent: {
      findFirst: async ({ where }: any) =>
        where.id === event.id && where.guildId === event.guildId
          ? { ...event }
          : null,
      updateMany: async () => ({ count: 1 }),
      update: async ({ data }: any) => Object.assign(event, data),
    },
    eventSignup: {
      findUnique: async ({ where }: any) =>
        rows.find(
          (row) =>
            row.discordUserId === where.eventId_discordUserId.discordUserId
        ),
      count: async () => rows.filter((r) => r.status === "CONFIRMED").length,
      update: async ({ where, data }: any) =>
        Object.assign(
          rows.find((r) => r.id === where.id),
          data
        ),
    },
    $transaction: async (run: any) => run(db),
  };
  const service = new EventService(db);
  const reject = async (guild: string, user: string, expected: string) => {
    let message = "";
    try {
      await service.promoteReserve(guild, event.id, user);
    } catch (error) {
      message = (error as Error).message;
    }
    assert(message.includes(expected), expected);
  };
  const promoted = await service.promoteReserve("guild", event.id, "second");
  assertEqual(promoted.status, "CONFIRMED", "Selected reserve confirmed");
  assertEqual(rows[0].status, "RESERVE", "Earlier reserve stays queued");
  assertEqual(
    (promoted.answers as Record<string, unknown>).q,
    "answer",
    "Form unchanged"
  );
  assertEqual(promoted.draftDisclosureVersion, 1, "Disclosure unchanged");
  assertEqual(promoted.queuedAt.getTime(), 2, "Queue timestamp unchanged");
  assert(promoted.confirmedAt instanceof Date, "Confirmation timestamp");
  assert(
    promoted.roleSyncPending && !promoted.promotionPending,
    "Only role work queued"
  );
  assert(
    promoted.roleSyncToken && !promoted.promotionToken,
    "Only role work versioned"
  );
  assertEqual(event.state, "CLOSED", "Event stays closed");
  await reject("guild", "second", "reserve sign-up");
  await reject("guild", "withdrawn", "reserve sign-up");
  await reject("guild", "missing", "reserve sign-up");
  await reject("other", "first", "not found");
  event.capacity = 1;
  await service.promoteReserve("guild", event.id, "first");
  assertEqual(event.capacity, 2, "Full event gains exactly one space");
  assertEqual(rows[0].status, "CONFIRMED", "Chosen reserve promoted");
  event.capacity = 5;
  await service.promoteReserve("guild", event.id, "third");
  assertEqual(event.capacity, 5, "Existing free space is used first");
  event.capacity = 0;
  await service.promoteReserve("guild", event.id, "fourth");
  assertEqual(event.capacity, 0, "Legacy zero capacity stays unlimited");
  event.state = "FINISHED";
  await reject("guild", "withdrawn", "active events");
  assertEqual(
    rows[2].status,
    "WITHDRAWN",
    "Rejected promotions leave status unchanged"
  );
});

test("manual promotion is registered and protected by organiser permissions", async () => {
  const command = new EventCommand();
  const option = command.data
    .toJSON()
    .options?.find((o) => o.name === "promote");
  assert(option, "Promotion subcommand exists");
  const oldAuth = PermissionsUtil.isUserAuthorised;
  const oldPromote = eventService.promoteReserve;
  let invoked = false;
  try {
    PermissionsUtil.isUserAuthorised = async () => false;
    eventService.promoteReserve = async () => {
      invoked = true;
      throw new Error("Unauthorised promotion");
    };
    await command.execute({
      guildId: "guild",
      options: { getSubcommand: () => "promote" },
    } as any);
    assert(!invoked, "Unauthorised caller cannot promote");
  } finally {
    PermissionsUtil.isUserAuthorised = oldAuth;
    eventService.promoteReserve = oldPromote;
  }
});
