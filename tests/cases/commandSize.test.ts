import { REST } from "discord.js";
import { test } from "../framework/test";
import { assert, assertEqual } from "../framework/assert";
import { ConfigManager } from "../../src/ConfigManager";
import { CommandHandler } from "../../src/commands/CommandHandler";
import { serializeCommand } from "../../src/commands/CommandContexts";
import {
  commandSize,
  validateCommandSizes,
  COMMAND_SIZE_LIMIT,
  COMMAND_SIZE_WARNING,
} from "../../src/commands/CommandSize";

test("all registered commands fit Discord's aggregate size limit in both scopes", () => {
  const handler = new CommandHandler();
  handler.loadCommands();
  for (const guildScoped of [false, true]) {
    const payload = handler.commands.map((command) =>
      serializeCommand(command, guildScoped)
    );
    validateCommandSizes(payload);
    const largest = payload
      .map((command) => ({ name: command.name, size: commandSize(command) }))
      .sort((a, b) => b.size - a.size);
    assert(
      largest.every(({ size }) => size <= COMMAND_SIZE_LIMIT),
      JSON.stringify(largest)
    );
    if (!guildScoped)
      console.log("Largest command sizes:", largest.slice(0, 6));
    const event = payload.find((c) => c.name === "event");
    const games = payload.find((c) => c.name === "event-game");
    assert(
      event &&
        "options" in event &&
        !event.options?.some((o) => o.name === "game"),
      "Old group is no longer registered"
    );
    const expected = [
      "manage",
      "announce",
      "sides",
      "rooms",
      "publish",
      "recover",
      "resolve-delivery",
      "registered",
      "lock",
      "swap",
      "add",
      "pick",
      "close",
      "cancel-availability",
      "start",
      "move",
      "result",
      "classify",
      "participants",
      "view",
      "history",
      "export",
      "stats",
    ];
    assert(
      games &&
        "options" in games &&
        JSON.stringify(games.options?.map((o) => o.name)) ===
          JSON.stringify(expected),
      "All 22 match operations retained with management entry"
    );
  }
});

test("command size counts nested options, choice values and only longest localizations", () => {
  const node = {
    name: "root",
    name_localizations: { fr: "longer", de: "abc" },
    description: "base",
    description_localizations: { fr: "tiny", de: null },
    options: [
      {
        name: "group",
        description: "g",
        options: [
          {
            name: "sub",
            description: "s",
            options: [
              {
                name: "opt",
                description: "o",
                choices: [
                  {
                    name: "A",
                    name_localizations: { fr: "AAA" },
                    value: "value",
                  },
                  { name: "B", value: 42 },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
  assertEqual(
    commandSize(node),
    35,
    "Names, descriptions, choices, longest localizations"
  );
});

test("command size guard warns at 7000 and rejects every command over 8000 by name", () => {
  const node = (name: string, size: number) => ({
    name,
    description: "x".repeat(size - name.length),
  });
  const warnings: string[] = [];
  validateCommandSizes(
    [
      node("ok", COMMAND_SIZE_WARNING - 1),
      node("warning", COMMAND_SIZE_WARNING),
      node("limit", COMMAND_SIZE_LIMIT),
    ],
    (message) => warnings.push(message)
  );
  assertEqual(warnings.length, 2, "Warn at threshold and hard limit");
  assert(warnings[0].includes("/warning size=7000/8000"), "Actionable warning");
  let message = "";
  try {
    validateCommandSizes([node("too-large", 8001), node("also-large", 9000)]);
  } catch (error) {
    message = String(error);
  }
  assert(
    message.includes("/too-large size=8001/8000") &&
      message.includes("/also-large size=9000/8000"),
    "Names and measured sizes in error"
  );
});

test("oversized commands block all REST registration including dev global clear", async () => {
  const handler = new CommandHandler();
  handler.loadCommands();
  handler.commands = [
    {
      ...handler.eventCommand,
      data: {
        toJSON: () => ({ name: "oversized", description: "x".repeat(8000) }),
      },
    } as any,
  ];
  const originalPut = REST.prototype.put;
  const originalError = console.error;
  const dev = ConfigManager.getConfig().dev;
  const originalDev = dev.enabled;
  const messages: string[] = [];
  let puts = 0;
  try {
    REST.prototype.put = async () => {
      puts++;
      return [];
    };
    console.error = (...args: unknown[]) => {
      messages.push(args.join(" "));
    };
    for (const enabled of [false, true]) {
      dev.enabled = enabled;
      await handler.registerCommands();
    }
    assertEqual(puts, 0, "No REST calls for invalid payload");
    assertEqual(
      messages.filter((message) =>
        message.includes("/oversized size=8009/8000")
      ).length,
      2,
      "Both scopes log the offending command"
    );
  } finally {
    REST.prototype.put = originalPut;
    console.error = originalError;
    dev.enabled = originalDev;
  }
});
