import { test } from "../framework/test";
import { assert } from "../framework/assert";
import CaptainPlanDMManager from "../../src/logic/CaptainPlanDMManager";
import { MessageSafetyUtil } from "../../src/util/MessageSafetyUtil";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import { ButtonInteraction, Client, Message, User } from "discord.js";

function createFakeUser(id: string, dmLog: any[]): User {
  return {
    id,
    bot: false,
    send: async (payload: any) => {
      dmLog.push(payload);
      const message = {
        edit: async (next: any) => {
          dmLog.push({ edit: next });
          return message;
        },
      };
      return message as any;
    },
  } as unknown as User;
}

function createFakeClient(user: User): Client {
  return {
    users: {
      fetch: async () => user,
    },
  } as unknown as Client;
}

function createDM(author: User, content: string, attachmentCount = 0): Message {
  return {
    author: author as User & { bot: boolean },
    guild: null,
    content,
    attachments: { size: attachmentCount },
  } as unknown as Message;
}

function createLoggingUser(
  id: string,
  dmLog: Record<string, { sent: string[]; edits: string[] }>
): User {
  return {
    id,
    bot: false,
    send: async (payload: any) => {
      if (!dmLog[id]) {
        dmLog[id] = { sent: [], edits: [] };
      }
      const content =
        typeof payload === "string" ? payload : (payload?.content as string);
      dmLog[id].sent.push(content);
      const message = {
        edit: async (next: any) => {
          const nextContent =
            typeof next === "string" ? next : (next?.content as string);
          dmLog[id].edits.push(nextContent);
          return message;
        },
      };
      return message as any;
    },
  } as unknown as User;
}

function createDirectoryClient(
  directory: Record<string, User>,
  dmLog: Record<string, { sent: string[]; edits: string[] }>
): Client {
  return {
    users: {
      fetch: async (id: string) => {
        if (!directory[id]) {
          directory[id] = createLoggingUser(id, dmLog);
        }
        return directory[id];
      },
    },
  } as unknown as Client;
}

function createTransport(
  deliveries: Record<string, string[]>
): (memberId: string, content: string) => boolean {
  return (memberId: string, content: string) => {
    if (!deliveries[memberId]) deliveries[memberId] = [];
    deliveries[memberId].push(content);
    return true;
  };
}

test("CaptainPlanDMManager reports a failed second DM", async () => {
  const dmLog: any[] = [];
  const user = createFakeUser("cap-failed-template", dmLog);
  const send = user.send.bind(user);
  user.send = async (payload) => {
    if (dmLog.length) throw new Error("DM unavailable");
    return send(payload);
  };
  const manager = new CaptainPlanDMManager();
  const originalSendMessage = DiscordUtil.sendMessage;
  const warnings: string[] = [];
  DiscordUtil.sendMessage = async (channel, content) => {
    warnings.push(`${channel}: ${content}`);
  };
  try {
    await manager.startForCaptain({
      client: createFakeClient(user),
      captainId: user.id,
      team: "BLUE",
      teamList: "Alice = ",
      members: [{ id: user.id, ign: "Alice" }],
    });
    assert(
      warnings.length === 1 && warnings[0].includes("blueTeamChat: **FAILED**"),
      "Partial delivery should trigger the existing team-chat fallback"
    );
    assert(
      manager.hasPendingSession(user.id),
      "Captain can still submit a plan manually"
    );
  } finally {
    DiscordUtil.sendMessage = originalSendMessage;
  }
});

test("CaptainPlanDMManager rejects empty or low-effort plans", async () => {
  const dmLog: any[] = [];
  const fakeUser = createFakeUser("cap-1", dmLog);
  const manager = new CaptainPlanDMManager();
  await manager.startForCaptain({
    client: createFakeClient(fakeUser),
    captainId: fakeUser.id,
    team: "RED",
    teamList: "Alice\nBob",
    members: [
      { id: "cap-1", ign: "Alice" },
      { id: "p2", ign: "Bob" },
    ],
  });

  const handled = await manager.handleDM(createDM(fakeUser, "hi"));
  assert(handled, "Manager should handle short message");
  assert(
    manager.hasPendingSession(fakeUser.id),
    "Session should stay in awaitMessage after rejection"
  );
  const feedback = dmLog[dmLog.length - 1];
  assert(
    typeof feedback === "object" &&
      feedback.content.includes("little more detail"),
    "Captain should receive guidance for short plans"
  );
});

test("Captain DM recovers from oversized and unacknowledged previews without sending stale plans", async () => {
  const dmLog: any[] = [];
  const captain = createFakeUser("preview-recovery", dmLog);
  const teammateLog: any[] = [];
  const teammate = createFakeUser("preview-teammate", teammateLog);
  const client = {
    users: {
      fetch: async (id: string) => (id === captain.id ? captain : teammate),
    },
  } as unknown as Client;
  const manager = new CaptainPlanDMManager();
  const send = captain.send.bind(captain);
  let losePreview = false;
  let lostId = "";
  captain.send = async (payload: any) => {
    if (typeof payload === "object" && payload.components) {
      assert(
        payload.content.length <= 2000,
        "Preview fits the Discord content limit"
      );
      if (losePreview) {
        lostId = payload.components[0].toJSON().components[0].custom_id;
        await send(payload);
        throw new Error("Lost preview acknowledgement");
      }
    }
    return send(payload);
  };
  const click = async (id: string) =>
    manager.handleButtonPress({
      customId: id,
      user: { id: captain.id },
      client,
      deferUpdate: async () => {},
      editReply: async () => {},
    } as unknown as ButtonInteraction);
  try {
    await manager.startForCaptain({
      client,
      captainId: captain.id,
      team: "RED",
      teamList: "Captain\nTeammate",
      members: [
        { id: captain.id, ign: "Captain" },
        { id: teammate.id, ign: "Teammate" },
      ],
    });
    await manager.handleDM(createDM(captain, "Hold middle. ".repeat(153)));
    assert(
      manager.hasPendingSession(captain.id) && manager.buttonIds.length === 0,
      "Oversized plan must leave the captain able to resubmit"
    );
    assert(
      dmLog.at(-1).content.includes("shorten"),
      "Captain receives private length guidance"
    );
    losePreview = true;
    await manager.handleDM(
      createDM(captain, "Obsolete private plan for defenders.")
    );
    assert(
      !!lostId &&
        manager.hasPendingSession(captain.id) &&
        manager.buttonIds.length === 0,
      "Unconfirmed preview delivery retires its controls and reopens submission"
    );
    losePreview = false;
    await manager.handleDM(
      createDM(captain, "Current private plan for attackers.")
    );
    const current = manager.buttonIds.find((id) =>
      id.startsWith("plan-confirm:")
    )!;
    assert(
      !!current && current !== lostId,
      "Replacement preview has a new identity"
    );
    await click(lostId);
    assert(teammateLog.length === 0, "Lost preview cannot deliver either plan");
    await click(current);
    await click(current);
    assert(
      teammateLog.length === 1 &&
        teammateLog[0].includes("Current private plan for attackers."),
      "Current plan reaches the actual teammate once"
    );
  } finally {
    manager.resetAllSessions();
  }
});

test("MessageSafetyUtil blocks mass mentions and slurs", () => {
  const mentionResult = MessageSafetyUtil.validateCaptainPlanMessage(
    "Focus mid @everyone bring invis pots",
    false
  );
  assert(!mentionResult.valid, "Mass mentions should be blocked");
  const slurResult = MessageSafetyUtil.validateCaptainPlanMessage(
    "our plan insults with slur retard",
    false
  );
  assert(!slurResult.valid, "Slurs should be blocked");
  const attachmentResult = MessageSafetyUtil.validateCaptainPlanMessage(
    "",
    true
  );
  assert(
    attachmentResult.valid,
    "Attachments should bypass length requirement"
  );
});

test("CaptainPlanDMManager confirms once and forwards plan to teammates", async () => {
  const dmLog: Record<string, { sent: string[]; edits: string[] }> = {};
  const deliveries: Record<string, string[]> = {};
  const directory: Record<string, User> = {
    "cap-3": createLoggingUser("cap-3", dmLog),
    p4: createLoggingUser("p4", dmLog),
    p5: createLoggingUser("p5", dmLog),
  };

  const client = createDirectoryClient(directory, dmLog);

  const manager = new CaptainPlanDMManager();
  manager.setTransport(createTransport(deliveries));
  await manager.startForCaptain({
    client,
    captainId: "cap-3",
    team: "RED",
    teamList: "One\nTwo",
    members: [
      { id: "cap-3", ign: "One" },
      { id: "p4", ign: "Two" },
      { id: "p5", ign: "Three" },
    ],
  });

  await manager.handleDM(
    createDM(directory["cap-3"], "Hold mid and rotate invis together.", 1)
  );

  await manager.__testSendAll("cap-3");
  const firstSendCount = deliveries["p4"]?.length ?? 0;
  assert(
    firstSendCount === 1,
    `Further clicks should not resend the plan (p4 got ${firstSendCount}, log: ${JSON.stringify(deliveries["p4"])})`
  );
});

test("CaptainPlanDMManager prompts for late joiners and can send only to them", async () => {
  const dmLog: Record<string, { sent: string[]; edits: string[] }> = {};
  const deliveries: Record<string, string[]> = {};
  const directory: Record<string, User> = {
    "cap-late": createLoggingUser("cap-late", dmLog),
    p10: createLoggingUser("p10", dmLog),
    "p-late": createLoggingUser("p-late", dmLog),
  };
  const client = createDirectoryClient(directory, dmLog);

  const manager = new CaptainPlanDMManager();
  manager.setTransport(createTransport(deliveries));
  await manager.startForCaptain({
    client,
    captainId: "cap-late",
    team: "BLUE",
    teamList: "Alpha\nBeta",
    members: [
      { id: "cap-late", ign: "Alpha" },
      { id: "p10", ign: "Beta" },
    ],
  });

  await manager.handleDM(
    createDM(directory["cap-late"], "Initial coordinated push plan.", 1)
  );
  const initialConfirm = {
    customId: manager.buttonIds.find((id) => id.startsWith("plan-confirm:"))!,
    user: { id: "cap-late" },
    client,
    deferUpdate: async () => {},
    editReply: async () => {},
  } as unknown as ButtonInteraction;
  await manager.handleButtonPress(initialConfirm);

  await manager.handleRosterUpdate({
    captainId: "cap-late",
    team: "BLUE",
    members: [
      { id: "cap-late", ign: "Alpha" },
      { id: "p10", ign: "Beta" },
      { id: "p-late", ign: "Gamma" },
    ],
    newJoiners: [{ id: "p-late", ign: "Gamma" }],
    client,
  });

  assert(
    manager.hasPendingSession("cap-late"),
    "Captain should be prompted for a late joiner plan"
  );
  const latePrompt = dmLog["cap-late"]?.sent.find((m) =>
    m.includes("New teammate")
  );
  assert(
    !!latePrompt,
    `Captain should receive late joiner prompt (log: ${JSON.stringify(dmLog["cap-late"])})`
  );

  assert(
    deliveries["p-late"]?.length === 1 &&
      deliveries["p-late"][0].includes("Initial coordinated push plan."),
    "Late joiner should immediately receive the confirmed plan"
  );
  await manager.handleDM(
    createDM(directory["cap-late"], "Updated plan for new member", 1)
  );
  const nextRoster = {
    captainId: "cap-late",
    team: "BLUE" as const,
    members: [
      { id: "cap-late", ign: "Alpha" },
      { id: "p10", ign: "Beta" },
      { id: "p-late", ign: "Gamma" },
      { id: "p-later", ign: "Delta" },
    ],
    newJoiners: [{ id: "p-later", ign: "Delta" }],
    client,
  };
  await manager.handleRosterUpdate(nextRoster);
  await manager.handleRosterUpdate(nextRoster);
  assert(
    deliveries["p-later"]?.length === 1 &&
      deliveries["p-later"][0].includes("Initial coordinated push plan."),
    "Duplicate roster notifications must not resend or expose unconfirmed revisions"
  );
  await manager.handleButtonPress({
    ...initialConfirm,
    customId: manager.buttonIds.find((id) =>
      id.startsWith("plan-confirm-new:")
    )!,
  } as ButtonInteraction);
  assert(
    deliveries["p-later"]?.length === 2 &&
      deliveries["p-later"][1].includes("Updated plan for new member"),
    "The revised plan should only be sent after confirmation"
  );
  await manager.handleRosterUpdate({
    ...nextRoster,
    members: [...nextRoster.members, { id: "p-latest", ign: "Echo" }],
    newJoiners: [{ id: "p-latest", ign: "Echo" }],
  });
  assert(
    deliveries["p-latest"]?.length === 1 &&
      deliveries["p-latest"][0].includes("Updated plan for new member"),
    "Future joiners should get the latest confirmed plan"
  );

  const lateCount = deliveries["p-late"]?.length ?? 0;
  const existingCount = deliveries["p10"]?.length ?? 0;
  assert(
    lateCount === 2 &&
      deliveries["p-late"][1].includes("Updated plan for new member"),
    "Late joiner should receive the original and the confirmed revision"
  );
  assert(
    existingCount === 1,
    `Existing teammate should keep original send only (got ${existingCount}, log: ${JSON.stringify(deliveries["p10"])})`
  );
});

test("CaptainPlanDMManager coalesces multiple late joiners into one prompt", async () => {
  const dmLog: Record<string, { sent: string[]; edits: string[] }> = {};
  const deliveries: Record<string, string[]> = {};
  const directory: Record<string, User> = {
    "cap-multi": createLoggingUser("cap-multi", dmLog),
    p20: createLoggingUser("p20", dmLog),
    "p-late-a": createLoggingUser("p-late-a", dmLog),
    "p-late-b": createLoggingUser("p-late-b", dmLog),
  };
  const client = createDirectoryClient(directory, dmLog);

  const manager = new CaptainPlanDMManager();
  manager.setTransport(createTransport(deliveries));
  await manager.startForCaptain({
    client,
    captainId: "cap-multi",
    team: "RED",
    teamList: "Alpha\nBeta",
    members: [
      { id: "cap-multi", ign: "Alpha" },
      { id: "p20", ign: "Beta" },
    ],
  });
  await manager.handleDM(
    createDM(
      directory["cap-multi"],
      "Initial coordinated plan for everyone.",
      1
    )
  );
  await manager.handleButtonPress({
    customId: manager.buttonIds.find((id) => id.startsWith("plan-confirm:"))!,
    user: { id: "cap-multi" },
    client,
    deferUpdate: async () => {},
    editReply: async () => {},
  } as unknown as ButtonInteraction);

  await manager.handleRosterUpdate({
    captainId: "cap-multi",
    team: "RED",
    members: [
      { id: "cap-multi", ign: "Alpha" },
      { id: "p20", ign: "Beta" },
      { id: "p-late-a", ign: "Gamma" },
    ],
    newJoiners: [{ id: "p-late-a", ign: "Gamma" }],
    client,
  });

  await manager.handleRosterUpdate({
    captainId: "cap-multi",
    team: "RED",
    members: [
      { id: "cap-multi", ign: "Alpha" },
      { id: "p20", ign: "Beta" },
      { id: "p-late-a", ign: "Gamma" },
      { id: "p-late-b", ign: "Delta" },
    ],
    newJoiners: [{ id: "p-late-b", ign: "Delta" }],
    client,
  });

  const captainLog = dmLog["cap-multi"];
  const lateMessages = captainLog.sent.slice(-2);
  assert(
    lateMessages[0].includes("New teammate(s)") &&
      !lateMessages[0].includes("```"),
    "Late instructions should be separate from the template"
  );
  assert(
    lateMessages[1].startsWith("**Mid Blocks Plan**") &&
      lateMessages[1].includes("Gamma = "),
    "Late template should be a standalone copyable message"
  );
  assert(
    captainLog.sent.length === 5,
    "Second late joiner should not send another pair"
  );
  assert(captainLog.edits.length === 2, "Both late messages should be updated");
  assert(
    captainLog.edits[0].includes("Gamma, Delta"),
    "Instructions should identify all pending joiners"
  );
  assert(
    captainLog.edits[1].includes("Gamma = \nDelta = "),
    "Template should include both new joiners"
  );

  await manager.handleDM(createDM(directory["cap-multi"], "Late plan.", 1));
  await manager.__testSendLate("cap-multi");

  assert(
    (deliveries["p-late-a"]?.length ?? 0) === 2 &&
      (deliveries["p-late-b"]?.length ?? 0) === 2 &&
      deliveries["p-late-a"][0].includes(
        "Initial coordinated plan for everyone."
      ) &&
      deliveries["p-late-b"][0].includes(
        "Initial coordinated plan for everyone."
      ),
    "Both late joiners should receive the original plan and the requested update"
  );
  assert(
    (deliveries["p20"]?.length ?? 0) === 1,
    "Existing teammates should only have the initial send"
  );
});

test("Captain DM confirms only the current preview for its actual owner", async () => {
  const dmLog: any[] = [];
  const deliveries: Record<string, string[]> = {};
  const captain = createFakeUser("preview-captain", dmLog);
  const client = createFakeClient(captain);
  const manager = new CaptainPlanDMManager();
  manager.setTransport(createTransport(deliveries));
  try {
    await manager.startForCaptain({
      client,
      captainId: captain.id,
      team: "RED",
      teamList: "Captain\nTeammate",
      members: [
        { id: captain.id, ign: "Captain" },
        { id: "teammate", ign: "Teammate" },
      ],
    });
    const click = async (id: string, userId = captain.id) =>
      manager.handleButtonPress({
        customId: id,
        user: { id: userId },
        client,
        deferUpdate: async () => {},
        editReply: async () => {},
        update: async () => {},
      } as unknown as ButtonInteraction);
    await manager.handleDM(
      createDM(captain, "First private plan with details.")
    );
    const old = manager.buttonIds.find((id) => id.startsWith("plan-confirm:"))!;
    await click(old, "other-team");
    assert(!deliveries.teammate, "Foreign click cannot deliver the plan");
    await click(manager.buttonIds.find((id) => id.startsWith("plan-resend:"))!);
    await manager.handleDM(
      createDM(captain, "Second private plan with details.")
    );
    const current = manager.buttonIds.find((id) =>
      id.startsWith("plan-confirm:")
    )!;
    assert(old !== current, "Every preview has its own confirmation identity");
    await click(old);
    assert(
      !deliveries.teammate,
      "Obsolete confirmation cannot deliver a new preview"
    );
    await click(current);
    await click(current);
    assert(
      deliveries.teammate?.length === 1 &&
        deliveries.teammate[0].includes("Second private plan"),
      "Only the current plan is delivered once"
    );
    assert(
      Object.keys(deliveries).join() === "teammate",
      "Delivery stays within the team"
    );
  } finally {
    manager.resetAllSessions();
  }
});

test("Replacement captain notification failure does not reject a committed assignment", async () => {
  const manager = new CaptainPlanDMManager();
  (manager as any).sessions.set("old-captain", { team: "RED" });
  (manager as any).startForCaptain = async () => {
    throw new Error("DM unavailable");
  };
  await manager.replaceCaptainDuringPlay(
    {} as Client,
    "RED",
    "old-captain",
    "new-captain"
  );
  assert(
    !manager.hasPendingSession("old-captain"),
    "former captain session invalidated"
  );
});
