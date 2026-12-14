import { InteractionContextType, SlashCommandBuilder } from "discord.js";
import { serializeCommand } from "../../src/commands/CommandContexts";
import { test } from "../framework/test";
import { assert } from "../framework/assert";
import HelpCommand from "../../src/commands/HelpCommand";
import { HELP_TOPICS } from "../../src/commands/HelpTopics";
import { CommandHandler } from "../../src/commands/CommandHandler";
import {
  createChatInputInteraction,
  FakeGuild,
  FakeGuildMember,
} from "../framework/mocks";
import { ConfigManager } from "../../src/ConfigManager";
import { Command } from "../../src/commands/CommandInterface";

const makeCmd = (
  name: string,
  description: string,
  executeSource: string
): Command => {
  const exec = new Function(`return async function(){ ${executeSource} }`)();
  return {
    data: {} as any,
    name,
    description,
    buttonIds: [],
    execute: exec as any,
  } as Command;
};

test("/help lists all reviewed executable player paths from the actual registry", async () => {
  const handler = new CommandHandler();
  handler.loadCommands();
  const i = createChatInputInteraction("U1", {
    strings: { scope: "user" },
  }) as any;
  await handler.helpCommand.execute(i);
  const fields =
    i.replies
      .find((r: any) => r.type === "reply")
      ?.payload?.embeds?.[0]?.toJSON().fields ?? [];
  assert(
    fields
      .find((field: any) => field.name === "Utilities")
      ?.value.includes(
        "**/game-request** — Generate a formatted game request to send to Shotbow hosts"
      ),
    "External host request template is described accurately under utilities"
  );
  const paths = fields.flatMap((field: any) =>
    [...field.value.matchAll(/\*\*\/([^*]+)\*\*/g)].map((m: any) => m[1])
  );
  const expected = [
    "ask",
    "website",
    "wiki",
    "shotbow",
    "maps",
    "register",
    "unregister",
    "registered",
    "sign up",
    "sign edit",
    "sign view",
    "sign withdraw",
    "spectate",
    "need",
    "game-request",
    "captainnominate",
    "class ban",
    "class bans",
    "team list",
    "teamless",
    "plan make",
    "missing",
    "mvp vote",
    "forfeit",
    "profile",
    "profilecreate",
    "stats",
    "history",
    "leaderboards",
    "titles",
    "wrapped",
    "season view",
    "season status",
    "igns",
    "name history",
    "nickname",
    "punished",
    "vc manage",
    "vc create",
    "vc delete",
    "vc lock",
    "vc unlock",
    "vc add",
    "vc remove",
    "vc limit",
    "vc info",
    "timestamp",
    "coinflip",
    "game scenario guide",
    "game scenario open",
    "game scenario report-class",
  ];
  assert(
    JSON.stringify(paths.sort()) === JSON.stringify(expected.sort()),
    `Player paths differ: ${JSON.stringify(paths)}`
  );

  const guild = new FakeGuild();
  const member = guild.addMember(
    new FakeGuildMember("U2", [ConfigManager.getConfig().roles.organiserRole])
  );
  const organiser = createChatInputInteraction("U2", {
    strings: { scope: "organiser" },
    guild: guild as any,
    member: member as any,
  }) as any;
  organiser.followUp = async (payload: any) => {
    organiser.replies.push({ type: "followUp", payload });
  };
  await handler.helpCommand.execute(organiser);
  const description = organiser.replies
    .flatMap((r: any) => r.payload?.embeds ?? [])
    .map((embed: any) => embed.toJSON().description ?? "")
    .join("\n");
  for (const name of [
    "team generate",
    "season configure",
    "game scenario cancel",
    "event-game announce",
    "event-game registered",
    "event-game result",
    "event-game stats",
  ]) {
    assert(description.includes(`/${name} —`), `Includes organiser /${name}`);
  }
  for (const name of expected) {
    assert(!description.includes(`/${name} —`), `Excludes player /${name}`);
  }
});

test("global command contexts allow bot DMs by default and hide guild-only operations", () => {
  const handler = new CommandHandler();
  handler.loadCommands();
  const expected = [
    "ask",
    "coinflip",
    "game-request",
    "help",
    "history",
    "leaderboards",
    "maps",
    "name",
    "profile",
    "profilecreate",
    "season",
    "shotbow",
    "stats",
    "timestamp",
    "titles",
    "website",
    "wiki",
    "wrapped",
  ];
  const dmCommands = handler.commands
    .filter((command) => {
      const global = serializeCommand(command, false);
      assert(
        "contexts" in global &&
          global.contexts?.includes(InteractionContextType.Guild),
        command.name + " missing guild context"
      );
      assert(
        !global.contexts?.includes(InteractionContextType.PrivateChannel),
        command.name + " exposes group DMs"
      );
      const dev = serializeCommand(command, true);
      assert(
        !("contexts" in dev),
        command.name + " sends contexts in guild registration"
      );
      return global.contexts?.includes(InteractionContextType.BotDM);
    })
    .map((command) => command.name);
  assert(
    JSON.stringify(dmCommands.sort()) === JSON.stringify(expected.sort()),
    "Unexpected DM command registry: " + dmCommands.join(", ")
  );
  const future = {
    ...makeCmd("future-command", "New command", ""),
    data: new SlashCommandBuilder()
      .setName("future-command")
      .setDescription("New command"),
  };
  const global = serializeCommand(future, false);
  assert(
    "contexts" in global &&
      global.contexts?.includes(InteractionContextType.BotDM),
    "New commands default to DM enabled"
  );
});

test("/help in bot DMs lists available commands and only read-only season paths", async () => {
  const handler = new CommandHandler();
  handler.loadCommands();
  const i = createChatInputInteraction("dm-help", {
    strings: { scope: "user" },
  }) as any;
  i.context = InteractionContextType.BotDM;
  await handler.helpCommand.execute(i);
  const fields = i.replies[0].payload.embeds[0].toJSON().fields ?? [];
  const text = fields.map((field: any) => field.value).join("\n");
  for (const name of [
    "name history",
    "shotbow",
    "stats",
    "season view",
    "season status",
    "game-request",
  ]) {
    assert(text.includes(`**/${name}**`), "Missing DM path: " + name);
  }
  for (const name of [
    "register",
    "nickname",
    "punished",
    "igns",
    "game request",
    "season configure",
  ]) {
    assert(!text.includes(`**/${name}**`), "Unexpected DM path: " + name);
  }
});

test("/help task menu filters privileged and DM topics and rechecks on selection", async () => {
  const handler = new CommandHandler();
  handler.loadCommands();
  const guild = new FakeGuild();
  const member = guild.addMember(
    new FakeGuildMember("help-user", [
      ConfigManager.getConfig().roles.organiserRole,
    ])
  );
  const interaction = createChatInputInteraction("help-user", {
    guild: guild as any,
    member: member as any,
  });
  await handler.helpCommand.execute(interaction);
  const menu =
    interaction.replies[0].payload.components[0].toJSON().components[0];
  assert(
    menu.options.some((o: any) => o.value === "organise"),
    "Organiser topic available"
  );
  await member.roles.remove(ConfigManager.getConfig().roles.organiserRole);
  let updated: any;
  await handler.helpCommand.handleSelectMenu({
    ...interaction,
    customId: "ux:help:topic",
    values: ["organise"],
    update: async (payload: any) => {
      updated = payload;
    },
  } as any);
  assert(
    !JSON.stringify(updated).includes("/event manage"),
    "Revoked organiser topic not rendered"
  );
  await handler.helpCommand.handleSelectMenu({
    ...interaction,
    customId: "ux:help:topic",
    values: ["profile"],
    update: async (payload: any) => {
      updated = payload;
    },
  } as any);
  assert(
    JSON.stringify(updated).includes("Apps → View player profile"),
    "Native user action documented"
  );
  assert(
    !JSON.stringify(updated).includes("/View player profile"),
    "No fake slash action"
  );
  const denied = createChatInputInteraction("help-user", {
    guild: guild as any,
    member: member as any,
    strings: { scope: "organiser" },
  });
  await handler.helpCommand.execute(denied);
  assert(
    !denied.replies[0].payload.embeds,
    "Explicit privileged reference denied"
  );
  const dm = createChatInputInteraction("dm-help");
  (dm as any).context = InteractionContextType.BotDM;
  await handler.helpCommand.execute(dm);
  const dmMenu = dm.replies[0].payload.components[0].toJSON().components[0];
  assert(
    !dmMenu.options.some((o: any) =>
      ["play", "events", "voice", "organise"].includes(o.value)
    ),
    "Guild-only journeys hidden in DM"
  );
});

test("Every Help journey uses real registered paths and renders bounded private guidance", async () => {
  const handler = new CommandHandler();
  handler.loadCommands();
  const guild = new FakeGuild();
  const member = guild.addMember(
    new FakeGuildMember("journey-user", [
      ConfigManager.getConfig().roles.organiserRole,
    ])
  );
  const interaction = createChatInputInteraction(member.id, {
    guild: guild as any,
    member: member as any,
  });
  await handler.helpCommand.execute(interaction);
  const payload = interaction.replies[0].payload;
  const options = payload.components[0].toJSON().components[0].options as {
    value: string;
  }[];
  assert(
    options.length === HELP_TOPICS.length && options.length <= 25,
    "All reviewed journeys are discoverable by an organiser"
  );
  for (const topic of HELP_TOPICS) {
    let fields: { name: string; value: string }[] = [];
    await handler.helpCommand.handleSelectMenu({
      ...interaction,
      customId: "ux:help:topic",
      values: [topic.id],
      update: async (response: {
        embeds: { toJSON(): { fields?: typeof fields } }[];
      }) => {
        fields = response.embeds[0].toJSON().fields ?? [];
      },
    } as any);
    for (const [path] of topic.steps) {
      assert(
        fields.some((field) => field.name === "/" + path),
        `Missing registered path in ${topic.id}: ${path}`
      );
    }
    assert(
      fields.length <= 25 &&
        fields.every(
          (field) => field.name.length <= 256 && field.value.length <= 1024
        ),
      "Discord field limits"
    );
    if (topic.id === "organise-match") {
      const announce = fields.find(
        (field) => field.name === "/event-game announce"
      );
      assert(
        announce?.value.includes("`type`") &&
          announce.value.includes("`time`") &&
          announce.value.includes("`map`"),
        "Required options derive from the builder"
      );
    }
  }
});

test("/help paginates large registries without dropping commands or exceeding Discord limits", async () => {
  for (const scope of ["user", "organiser"] as const) {
    const roots =
      scope === "user"
        ? [
            "ask",
            "website",
            "wiki",
            "shotbow",
            "maps",
            "register",
            "unregister",
            "registered",
            "sign",
          ]
        : [
            "announce",
            "event",
            "event-game",
            "captain",
            "player",
            "winner",
            "scripts",
            "punish",
            "verify",
          ];
    const expected: string[] = [];
    const commands = roots.map((root) => {
      const data = new SlashCommandBuilder()
        .setName(root)
        .setDescription("Test command");
      for (let n = 0; n < 20; n++) {
        const name = `action-${n}`;
        data.addSubcommand((sub) =>
          sub.setName(name).setDescription("Description ".repeat(8))
        );
        expected.push(`${root} ${name}`);
      }
      return { ...makeCmd(root, "Test command", ""), data };
    });
    commands.push({
      ...makeCmd(
        "unknown-privileged",
        "Must not be advertised automatically",
        ""
      ),
      data: new SlashCommandBuilder()
        .setName("unknown-privileged")
        .setDescription("Unreviewed command"),
    });
    const pages: any[] = [];
    const send = async (payload: any) => {
      pages.push(payload.embeds[0]);
    };
    await new HelpCommand(() => commands).execute({
      options: { getString: () => scope },
      guild: new FakeGuild(),
      member: new FakeGuildMember("U2", [
        ConfigManager.getConfig().roles.organiserRole,
      ]),
      reply: send,
      followUp: send,
    } as any);
    assert(pages.length > 1, "Large registry is paginated");
    const text = pages
      .map((page) => {
        const data = page.toJSON();
        assert(
          page.length <= 6000 && (data.description?.length ?? 0) <= 4096,
          "Embed limits"
        );
        assert(
          (data.fields ?? []).length <= 25 &&
            (data.fields ?? []).every(
              (field: any) => field.value.length <= 1024
            ),
          "Field limits"
        );
        return [
          data.description,
          ...(data.fields ?? []).map((field: any) => field.value),
        ].join("\n");
      })
      .join("\n");
    for (const path of expected) {
      assert(
        text.includes(scope === "user" ? `**/${path}**` : `/${path} —`),
        "No omitted reviewed path"
      );
    }
    assert(
      !text.includes("/unknown-privileged"),
      "Unreviewed root is not advertised"
    );
  }
});
