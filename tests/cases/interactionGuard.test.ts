import { test } from "../framework/test";
import { assert } from "../framework/assert";
import { InteractionGuard } from "../../src/util/InteractionGuard";
import {
  createChatInputInteraction,
  createControlInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import { ConfigManager } from "../../src/ConfigManager";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";
import { CommandHandler } from "../../src/commands/CommandHandler";
import { Command } from "../../src/commands/CommandInterface";
import { serializeCommand } from "../../src/commands/CommandContexts";
import { GameRecoveryCoordinator } from "../../src/logic/ActiveGameRecovery";
import { OwnedInteractionSessions } from "../../src/util/OwnedInteractionSessions";
import {
  parseInteractionId,
  resolveComponentRoute,
} from "../../src/util/InteractionRoutes";

function withMockedNow(times: number[], fn: () => void | Promise<void>) {
  const origNow = Date.now;
  let idx = 0;
  Date.now = () => times[Math.min(idx, times.length - 1)];
  return Promise.resolve(fn()).finally(() => {
    Date.now = origNow;
  });
}

test("Rate limit blocks 3 repeated uses of same command in 10s", async () => {
  const guard = new InteractionGuard();
  const i = createChatInputInteraction("U1");
  (i as any).inGuild = () => false;
  (i as any).isChatInputCommand = () => true;
  (i as any).commandName = "test";

  await withMockedNow([0, 3000, 6000, 9000], async () => {
    assert(await guard.checkRateLimit(i), "First allowed");
    assert(await guard.checkRateLimit(i), "Second allowed");
    assert(await guard.checkRateLimit(i), "Third allowed");
    const allowed = await guard.checkRateLimit(i);
    assert(!allowed, "Fourth blocked by repeated use rule");
  });
});

test("Autocomplete updates do not consume the submitted-command rate limit", async () => {
  const guard = new InteractionGuard();
  const autocomplete = createChatInputInteraction("autocomplete-user") as any;
  autocomplete.isAutocomplete = () => true;
  autocomplete.commandName = "game-request";
  autocomplete.respond = async () => {};
  const submit = createChatInputInteraction("autocomplete-user") as any;
  submit.commandName = "game-request";

  await withMockedNow([0, 100, 200, 300, 400], async () => {
    for (let i = 0; i < 4; i += 1) {
      assert(await guard.checkRateLimit(autocomplete), "Autocomplete allowed");
    }
    assert(
      await guard.checkRateLimit(submit),
      "First submitted command allowed"
    );
  });
});

test("Rate limit escalates cooldown duration on repeated violations", async () => {
  const guard = new InteractionGuard();
  const i = createChatInputInteraction("U2");
  (i as any).inGuild = () => false;
  (i as any).isChatInputCommand = () => true;
  (i as any).commandName = "test";

  await withMockedNow(
    [
      0,
      3000,
      6000,
      9000, // violation 1
      12000,
      15000,
      18000,
      21000, // violation 2
    ],
    async () => {
      for (let n = 0; n < 4; n += 1) {
        await guard.checkRateLimit(i);
      }
      const firstBlock = await guard.checkRateLimit(i);
      assert(!firstBlock, "First cooldown applied");
      for (let n = 0; n < 4; n += 1) {
        await guard.checkRateLimit(i);
      }
      const secondBlock = await guard.checkRateLimit(i);
      assert(!secondBlock, "Cooldown escalated on repeated violation");
    }
  );
});

test("Organiser is exempt from rate limiting", async () => {
  const guard = new InteractionGuard();
  const cfg = ConfigManager.getConfig();
  const guild = new FakeGuild() as any;
  const member = new FakeGuildMember("ORG");
  await member.roles.add(cfg.roles.organiserRole);
  guild.addMember(member);

  const i = createChatInputInteraction("ORG", {
    guild,
    member: member as any,
  }) as any;
  i.inGuild = () => true;
  i.isChatInputCommand = () => true;

  await withMockedNow([0, 100, 200, 300], async () => {
    assert(await guard.checkRateLimit(i), "Organiser allowed");
    assert(await guard.checkRateLimit(i), "Organiser allowed again");
    assert(await guard.checkRateLimit(i), "Organiser allowed again");
  });
});

test("Input filter blocks unsafe string options", async () => {
  const guard = new InteractionGuard();
  const i = createChatInputInteraction("U3") as any;
  i.isChatInputCommand = () => true;
  i.inGuild = () => false;
  i.options = {
    data: [
      {
        type: ApplicationCommandOptionType.String,
        name: "reason",
        value: "you are a cunt",
      },
    ],
  } as any;

  const ok = await guard.checkInputSafety(i);
  assert(!ok, "Unsafe input rejected");
  const reply = i.replies.find((r: any) => r.type === "reply");
  assert(!!reply, "Replies with warning");
});

test("Input filter allows clean string options", async () => {
  const guard = new InteractionGuard();
  const i = createChatInputInteraction("U4") as any;
  i.isChatInputCommand = () => true;
  i.inGuild = () => false;
  i.options = {
    data: [
      {
        type: ApplicationCommandOptionType.String,
        name: "note",
        value: "gg nice play",
      },
    ],
  } as any;

  const ok = await guard.checkInputSafety(i);
  assert(ok, "Safe input allowed");
});

test("Rate limit blocks too many unique commands in 15s", async () => {
  const guard = new InteractionGuard();
  const makeInteraction = (name: string) => {
    const i = createChatInputInteraction("U5") as any;
    i.isChatInputCommand = () => true;
    i.inGuild = () => false;
    i.commandName = name;
    return i;
  };

  await withMockedNow([0, 2000, 4000, 6000, 8000, 10000], async () => {
    assert(await guard.checkRateLimit(makeInteraction("a")), "cmd a allowed");
    assert(await guard.checkRateLimit(makeInteraction("b")), "cmd b allowed");
    assert(await guard.checkRateLimit(makeInteraction("c")), "cmd c allowed");
    assert(await guard.checkRateLimit(makeInteraction("d")), "cmd d allowed");
    assert(await guard.checkRateLimit(makeInteraction("e")), "cmd e allowed");
    const blocked = await guard.checkRateLimit(makeInteraction("f"));
    assert(!blocked, "6th unique command blocked");
  });
});

test("Modal input safety uses real text field shape and native selectors share action rate keys", async () => {
  const guard = new InteractionGuard();
  const bad = createControlInteraction(
    "modal",
    "ux:vc:create:" + "a".repeat(24),
    "modal-user",
    { fields: { name: "@everyone" } }
  );
  assert(!(await guard.checkInputSafety(bad)), "Unsafe modal field rejected");
  const clean = createControlInteraction(
    "modal",
    "ux:vc:create:" + "a".repeat(24),
    "modal-user",
    { fields: { name: "Room name", optional: "" } }
  );
  assert(await guard.checkInputSafety(clean), "Legitimate input allowed");
  for (let index = 0; index < 4; index++) {
    const select = createControlInteraction(
      "user-select",
      "ux:vc:invite:" + String(index).repeat(24),
      "select-user"
    );
    assert(
      (await guard.checkRateLimit(select)) === index < 3,
      "Token rotation cannot evade native selection rate limit"
    );
  }
});

test("Owner-bound sessions enforce identity, expiration, capacity and synchronous consumption", () => {
  const actor = { userId: "user", guildId: "guild", channelId: "channel" };
  const sessions = new OwnedInteractionSessions<string>(1000, 2);
  const originalNow = Date.now;
  let now = 100;
  Date.now = () => now;
  try {
    const token = sessions.create(actor, "target");
    assert(
      sessions.get(token, { ...actor, guildId: "different" }) === undefined,
      "Guild bound"
    );
    assert(
      sessions.get(token, { ...actor, channelId: "different" }) === undefined,
      "Channel bound"
    );
    assert(
      sessions.consume(token, { ...actor, userId: "foreign" }) === undefined,
      "Foreign actor cannot consume"
    );
    assert(
      sessions.allowNavigation(token, actor),
      "Initial navigation admitted"
    );
    assert(
      !sessions.allowNavigation(token, actor),
      "Rapid navigation throttled"
    );
    assert(
      sessions.consume(token, actor) === "target" &&
        sessions.consume(token, actor) === undefined,
      "Single use"
    );
    const oldest = sessions.create(actor, "oldest");
    sessions.create(actor, "second");
    const latest = sessions.create(actor, "latest");
    assert(sessions.get(oldest, actor) === undefined, "Capacity bounded");
    assert(
      parseInteractionId("ux:vc:delete:" + latest, "ux:vc:")?.token === latest,
      "Delimited token parsed"
    );
    assert(
      !parseInteractionId("ux:vc:delete:" + latest + ":extra", "ux:vc:"),
      "Extra segments rejected"
    );
    now += 1000;
    assert(
      sessions.get(latest, actor) === undefined,
      "Expired session rejected"
    );
  } finally {
    Date.now = originalNow;
  }
});

test("Dispatcher separates new namespace owners and context command types, preserving legacy matching", async () => {
  const handler = new CommandHandler();
  const calls: string[] = [];
  const base = {
    name: "same",
    description: "test",
    buttonIds: [],
    execute: async () => {},
  };
  const slash: Command = {
    ...base,
    data: new SlashCommandBuilder().setName("same").setDescription("test"),
    execute: async () => {
      calls.push("slash");
    },
  };
  const message: Command = {
    ...base,
    data: new ContextMenuCommandBuilder()
      .setName("same")
      .setType(ApplicationCommandType.Message),
    execute: async () => {
      calls.push("message");
    },
  };
  const user: Command = {
    ...base,
    data: new ContextMenuCommandBuilder()
      .setName("same")
      .setType(ApplicationCommandType.User),
    execute: async () => {
      calls.push("user");
    },
  };
  const control: Command = {
    ...slash,
    interactionNamespace: "ux:vc:",
    userSelectMenuIds: ["ux:vc:invite:"],
    buttonIds: ["ux:vc:open", "legacy_"],
    handleUserSelectMenu: async () => {
      calls.push("select");
    },
    handleButtonPress: async () => {
      calls.push("legacy");
    },
  };
  handler.commands = [slash, message, user, control];
  const guild = new FakeGuild() as any;
  const makeContext = (
    kind: ApplicationCommandType.Message | ApplicationCommandType.User,
    inGuild: boolean
  ) =>
    Object.assign(
      createChatInputInteraction("context-user", {
        commandName: "same",
        guild: inGuild ? guild : undefined,
      }),
      {
        isChatInputCommand: () => false,
        isMessageContextMenuCommand: () =>
          kind === ApplicationCommandType.Message,
        isUserContextMenuCommand: () => kind === ApplicationCommandType.User,
        commandType: kind,
        targetId: "target",
      }
    );
  await handler.handleInteraction(
    makeContext(ApplicationCommandType.User, true)
  );
  await handler.handleInteraction(
    makeContext(ApplicationCommandType.Message, true)
  );
  await handler.handleInteraction(
    createChatInputInteraction("slash-user", { commandName: "same", guild })
  );
  await handler.handleInteraction(
    makeContext(ApplicationCommandType.User, false)
  );
  assert(
    calls.join(",") === "user,message,slash",
    "Dispatch by type and name, rejecting context DMs"
  );
  const global = serializeCommand(user, false);
  assert(
    "contexts" in global &&
      global.contexts?.length === 1 &&
      global.contexts[0] === InteractionContextType.Guild,
    "Context menu global scope is guild-only"
  );
  assert(
    !("contexts" in serializeCommand(user, true)),
    "Dev guild scope omits contexts"
  );
  const select = createControlInteraction(
    "user-select",
    "ux:vc:invite:" + "a".repeat(24),
    "select-user",
    { guild }
  );
  await handler.handleInteraction(select);
  assert(calls.includes("select"), "Native select dispatched");
  const stale = createControlInteraction(
    "button",
    "ux:vc:open-extra",
    "stale-user",
    { guild }
  );
  await handler.handleInteraction(stale);
  assert(
    stale.replies.length === 1 &&
      /no longer available/i.test(stale.replies[0].payload.content),
    "Exact ID cannot match a longer name"
  );
  assert(
    !resolveComponentRoute([control, { ...control }], select),
    "Conflicting namespace ownership fails closed"
  );
  const legacy = createControlInteraction(
    "button",
    "legacy_123",
    "legacy-user",
    { guild }
  );
  await handler.handleInteraction(legacy);
  assert(calls.includes("legacy"), "Legacy prefix still works");
});

test("Only explicitly classified registered controls bypass recovery and counted operations release", async () => {
  const handler = new CommandHandler();
  const guild = new FakeGuild() as any;
  let handled = 0;
  const event: Command = {
    name: "event-game",
    description: "test",
    data: new SlashCommandBuilder()
      .setName("event-game")
      .setDescription("test"),
    execute: async () => {},
    buttonIds: ["ux:eg:normal:"],
    userSelectMenuIds: ["ux:eg:select:"],
    interactionNamespace: "ux:eg:",
    recoveryIndependentIds: ["ux:eg:select:"],
    handleUserSelectMenu: async () => {
      handled++;
    },
    handleButtonPress: async () => {
      handled++;
    },
  };
  handler.commands = [event];
  const control = (kind: "button" | "user-select", action: string) =>
    createControlInteraction(
      kind,
      "ux:eg:" + action + ":" + "a".repeat(24),
      "recovery-user",
      { guild }
    );
  GameRecoveryCoordinator.beginStartup();
  try {
    await handler.handleInteraction(control("user-select", "select"));
    const blocked = control("button", "normal");
    await handler.handleInteraction(blocked);
    assert(
      handled === 1 && blocked.replies.length === 1,
      "Only independent event selection admitted"
    );
  } finally {
    GameRecoveryCoordinator.finishStartup(null);
  }
  await handler.handleInteraction(control("button", "normal"));
  assert(handled === 2, "Normal operation admitted after recovery");
  const release = await GameRecoveryCoordinator.claimDiscordRecovery(100);
  release();
});

test("Dispatcher failure matrix preserves shared messages, privacy and recovery admission", async () => {
  const handler = new CommandHandler();
  const guild = new FakeGuild() as any;
  let calls = 0;
  let failure: (i: any) => Promise<void>;
  const command: Command = {
    name: "matrix",
    description: "test",
    data: new SlashCommandBuilder().setName("matrix").setDescription("test"),
    interactionNamespace: "ux:matrix:",
    buttonIds: ["ux:matrix:button:"],
    selectMenuIds: ["ux:matrix:string:"],
    userSelectMenuIds: ["ux:matrix:user:"],
    modalIds: ["ux:matrix:modal:"],
    execute: async (i) => {
      calls++;
      await failure(i);
    },
    handleButtonPress: async (i) => {
      calls++;
      await failure(i);
    },
    handleSelectMenu: async (i) => {
      calls++;
      await failure(i);
    },
    handleUserSelectMenu: async (i) => {
      calls++;
      await failure(i);
    },
    handleModalSubmit: async (i) => {
      calls++;
      await failure(i);
    },
  };
  handler.commands = [command];
  let sequence = 0;
  const types = [
    "slash",
    "button",
    "string-select",
    "user-select",
    "modal",
  ] as const;
  for (const kind of types) {
    for (const mode of [
      "unacknowledged",
      "deferred",
      "replied",
      "expired",
      "already-acknowledged",
      "failed-response",
    ] as const) {
      const user = "matrix-" + ++sequence;
      const action =
        kind === "string-select"
          ? "string"
          : kind === "user-select"
            ? "user"
            : kind;
      const i: any =
        kind === "slash"
          ? createChatInputInteraction(user, { guild, commandName: "matrix" })
          : createControlInteraction(
              kind,
              "ux:matrix:" + action + ":" + "a".repeat(24),
              user,
              { guild }
            );
      i.followUp = async (payload: unknown) => {
        i.replies.push({ type: "followUp", payload });
      };
      failure = async (interaction) => {
        if (mode === "deferred") {
          if (kind === "slash") await interaction.deferReply();
          else await interaction.deferUpdate();
        }
        if (mode === "replied")
          await interaction.reply({ content: "original" });
        if (mode === "failed-response") {
          interaction.reply = async () => {
            throw new Error("Response unavailable");
          };
        }
        if (mode === "expired" || mode === "already-acknowledged")
          throw Object.assign(new Error("Callback rejected"), {
            code: mode === "expired" ? 10062 : 40060,
          });
        throw new Error("Injected handler failure");
      };
      const before = calls;
      await handler.handleInteraction(i);
      assert(calls === before + 1, kind + " dispatched once");
      if (
        mode === "expired" ||
        mode === "already-acknowledged" ||
        mode === "failed-response"
      ) {
        assert(
          i.replies.length === 0,
          kind + " never replays rejected callback"
        );
      } else {
        const response = i.replies.at(-1);
        assert(
          response.payload.content.includes("check the current state"),
          "Uncertain mutation guidance"
        );
        if (mode === "deferred" && kind === "slash") {
          assert(
            response.type === "editReply",
            "Deferred slash completes response"
          );
        } else {
          assert(
            response.type ===
              (mode === "unacknowledged" ? "reply" : "followUp"),
            "No shared source overwrite"
          );
          assert(
            response.payload.flags === MessageFlags.Ephemeral,
            "Failure is private"
          );
        }
      }
      const release = await GameRecoveryCoordinator.claimDiscordRecovery(100);
      release();
    }
  }
});

test("Dispatcher acknowledges blocked, missing and failed autocomplete exactly once", async () => {
  const handler = new CommandHandler();
  let handled = 0;
  const command: Command = {
    name: "test",
    description: "test",
    data: new SlashCommandBuilder().setName("test").setDescription("test"),
    buttonIds: [],
    execute: async () => {},
    handleAutocomplete: async () => {
      handled++;
      throw new Error("Lookup unavailable");
    },
  };
  handler.commands = [command];
  const make = (user: string, name = "test") => {
    const responses: unknown[] = [];
    const interaction = Object.assign(
      createChatInputInteraction(user, {
        commandName: name,
        guild: new FakeGuild() as any,
      }),
      {
        isChatInputCommand: () => false,
        isAutocomplete: () => true,
        isRepliable: () => false,
        responded: false,
        respond: async (choices: unknown) => {
          responses.push(choices);
          interaction.responded = true;
        },
      }
    );
    return { interaction, responses };
  };
  GameRecoveryCoordinator.beginStartup();
  try {
    const blocked = make("blocked");
    await handler.handleInteraction(blocked.interaction);
    assert(
      JSON.stringify(blocked.responses) === "[[]]",
      "Blocked autocomplete acknowledged"
    );
    assert(handled === 0, "Recovery did not admit the handler");
  } finally {
    GameRecoveryCoordinator.finishStartup(null);
  }
  const missing = make("missing", "unknown");
  await handler.handleInteraction(missing.interaction);
  assert(
    JSON.stringify(missing.responses) === "[[]]",
    "Unknown autocomplete acknowledged"
  );
  const failed = make("failed");
  await handler.handleInteraction(failed.interaction);
  assert(
    JSON.stringify(failed.responses) === "[[]]",
    "Failed autocomplete acknowledged"
  );
  assert(handled === 1, "Handler admitted after recovery");
  command.handleAutocomplete = async (interaction) => {
    await interaction.respond([{ name: "Player", value: "player" }]);
    throw new Error("Failure after response");
  };
  const answered = make("answered");
  await handler.handleInteraction(answered.interaction);
  assert(
    answered.responses.length === 1,
    "Already answered autocomplete not retried"
  );
  const release = await GameRecoveryCoordinator.claimDiscordRecovery(100);
  release();
});
