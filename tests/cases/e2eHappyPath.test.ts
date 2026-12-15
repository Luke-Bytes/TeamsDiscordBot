import { test } from "../framework/test";
import { assert, assertDiscordMessagePayload } from "../framework/assert";
import {
  createChatInputInteraction,
  createButtonInteraction,
  createControlInteraction,
  FakeGuild,
  FakeGuildMember,
  FakeVoiceChannel,
} from "../framework/mocks";
import { ConfigManager } from "../../src/ConfigManager";
import { CurrentGameManager } from "../../src/logic/CurrentGameManager";
import RegisterCommand from "../../src/commands/RegisterCommand";
import AnnouncementCommand from "../../src/commands/AnnouncementCommand";
import { CommandHandler } from "../../src/commands/CommandHandler";
import { gameFeed } from "../../src/logic/gameFeed/GameFeed";
import { addRegisteredPlayersFeed } from "../../src/logic/gameFeed/RegisteredGameFeed";
import { addTeamsGameFeed } from "../../src/logic/gameFeed/TeamsGameFeed";
import {
  createGameSnapshot,
  restoreGameSnapshot,
} from "../../src/logic/ActiveGameRecovery";
import { routeScenarioInteraction } from "../../src/logic/scenarios/ScenarioInteractionRouter";
import {
  EventDraftService,
  eventDraftService,
} from "../../src/logic/EventDraftService";
import { rememberEventPickingChannel } from "../../src/logic/EventPickingOwnership";
import { createEventDraftPersistenceFixture } from "../framework/eventDraftDiscordFixture";
import { createMatchPersistenceFixture } from "../framework/offlinePrisma";
import RegisteredCommand from "../../src/commands/RegisteredCommand";
import CaptainCommand from "../../src/commands/CaptainCommand";
import TeamCommand from "../../src/commands/TeamCommand";
import GameCommand from "../../src/commands/GameCommand";
import NeedCommand from "../../src/commands/NeedCommand";
import MissingCommand from "../../src/commands/MissingCommand";
import PlayerCommand from "../../src/commands/PlayerCommand";
import PlanCommand from "../../src/commands/PlanCommand";
import CaptainPlanDMManager from "../../src/logic/CaptainPlanDMManager";
import ClassbanCommand from "../../src/commands/ClassbanCommand";
import MVPCommand from "../../src/commands/MVPCommand";
import WinnerCommand from "../../src/commands/WinnerCommand";
import { DiscordUtil } from "../../src/util/DiscordUtil";
import { Channels } from "../../src/Channels";
import { prismaClient } from "../../src/database/prismaClient";
import { MojangAPI } from "../../src/api/MojangAPI";
import { GuildMemberRoleManager, MessageFlags } from "discord.js";
import { deferred, withImmediateTimers } from "../framework/timers";
import { SeasonService } from "../../src/database/SeasonService";
import { PrismaUtils } from "../../src/util/PrismaUtils";

// Helper to set prototype so instanceof GuildMemberRoleManager passes
function makeRoleManagerLike(obj: any) {
  try {
    Object.setPrototypeOf(obj, (GuildMemberRoleManager as any).prototype);
  } catch {} // eslint-disable-line no-empty
}

test("Friendly War journey: registration, captains, teams, panel start, class bans, end, MVP, winner, panel finalisation and stale controls", () =>
  withImmediateTimers(async () => {
    const config = ConfigManager.getConfig();
    const organiserRole = config.roles.organiserRole || "organiser";
    const captainRole = config.roles.captainRole || "captain";
    const blueRole = config.roles.blueTeamRole || "blue";
    const redRole = config.roles.redTeamRole || "red";

    // Fake guild and members
    const guild = new FakeGuild() as any;
    const organiser = new FakeGuildMember("org");
    await organiser.roles.add(organiserRole);
    makeRoleManagerLike(organiser.roles);
    guild.addMember(organiser);

    const players: FakeGuildMember[] = [];
    const playerNames: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const id = `p${i}`;
      const ign = `Player${i}`;
      const member = new FakeGuildMember(id);
      guild.addMember(member);
      players.push(member);
      playerNames.push(ign);
    }

    // Match cleanup must observe a resolvable captain role projection.
    guild.roles.cache = new Map([
      [
        captainRole,
        {
          id: captainRole,
          get members() {
            return new Map(
              players
                .filter((member) => member.roles.cache.has(captainRole))
                .map((member) => [member.id, member])
            );
          },
        },
      ],
    ]);
    for (const member of players) {
      const remove = member.roles.remove;
      member.roles.remove = async (role: any) =>
        remove(typeof role === "string" ? role : role.id);
    }

    // Stubs and captures
    const sent: any[] = [];
    const origSend = DiscordUtil.sendMessage;
    const origGetMember = DiscordUtil.getGuildMember;
    const origClean = (DiscordUtil as any).cleanUpAllChannelMessages;
    const origMoveToVC = (DiscordUtil as any).moveToVC;
    const origAssignRole = (DiscordUtil as any).assignRole;
    const origBatchRem = (DiscordUtil as any).batchRemoveRoleFromMembers;
    const origBatchMove = (DiscordUtil as any).batchMoveMembersToChannel;
    const origGameFeed = (Channels as any).gameFeed;
    const origRegistration = Channels.registration;
    const origAnnouncements = Channels.announcements;
    const origPicking = Channels.teamPicking;
    const origRedChat = Channels.redTeamChat;
    const origBlueChat = Channels.blueTeamChat;
    const origNeed = NeedCommand.instance;
    const origPlans = CaptainPlanDMManager.instance;
    const origTeams = TeamCommand.instance;
    const origPunishment = prismaClient.playerPunishment;
    const origSeason = prismaClient.season;
    const origStats = prismaClient.playerStats;
    const origUsernameToUUID = (MojangAPI as any).usernameToUUID;
    const origUuidToUsername = (MojangAPI as any).uuidToUsername;
    const origFindFirst = (prismaClient as any).player.findFirst;
    const origFindRaw = (prismaClient as any).player.findRaw;
    const origFindUnique = (prismaClient as any).player.findUnique;
    const origByDiscord = (prismaClient as any).player.byDiscordSnowflake;
    const origCreate = (prismaClient as any).player.create;
    const origUpdate = (prismaClient as any).player.update;
    const origTransaction = prismaClient.$transaction;
    const origFindGame = prismaClient.game.findUnique;
    const origMarkCleanup = (prismaClient as any).game.updateMany;
    const origAfterGameSaved = SeasonService.afterGameSaved;
    const origDisplayName = PrismaUtils.getDisplayNameWithTitle;
    const origProfileLookup = prismaClient.profile.findUnique;
    const origExit = process.exit;

    try {
      DiscordUtil.getGuildMember = (interaction) => interaction.member as any;
      (DiscordUtil as any).sendMessage = async (_ch: any, content: any) => {
        assertDiscordMessagePayload(content);
        sent.push(content);
      };
      (DiscordUtil as any).cleanUpAllChannelMessages = async () => {};
      (DiscordUtil as any).moveToVC = async () => {};
      (DiscordUtil as any).assignRole = async () => {};
      (DiscordUtil as any).batchRemoveRoleFromMembers = async () => {};
      (DiscordUtil as any).batchMoveMembersToChannel = async () => {};
      PrismaUtils.getDisplayNameWithTitle = async (
        _playerId: string,
        fallback: string
      ) => fallback;

      // Capture actual Discord transport payloads while keeping the game,
      // roster and captain plan operations authoritative.
      const posts: { channel: string; payload: any; message: any }[] = [];
      const makeChannel = (id: string) => ({
        id,
        guild,
        url: `https://discord.test/${id}`,
        isSendable: () => true,
        isTextBased: () => true,
        messages: {
          fetch: async (id: any) =>
            posts.find((post) => post.message.id === (id.message ?? id))
              ?.message,
        },
        send: async (payload: any) => {
          assertDiscordMessagePayload(payload);
          const message = {
            id: `post-${posts.length}`,
            url: `https://discord.test/post-${posts.length}`,
            edit: async (next: any) => {
              assertDiscordMessagePayload(next);
              message.lastEdit = next;
              return message;
            },
            lastEdit: null as any,
            embeds: payload.embeds ?? [],
            components: payload.components ?? [],
            deleted: false,
            delete: async () => {
              message.deleted = true;
            },
            channelId: id,
          };
          posts.push({ channel: id, payload, message });
          return message;
        },
      });
      Channels.gameFeed = makeChannel(config.channels.gameFeed) as any;
      Channels.registration = makeChannel(config.channels.registration) as any;
      Channels.announcements = makeChannel(
        config.channels.announcements
      ) as any;
      Channels.teamPicking = makeChannel(
        config.channels.teamPickingChat
      ) as any;
      Channels.redTeamChat = makeChannel(config.channels.redTeamChat) as any;
      Channels.blueTeamChat = makeChannel(config.channels.blueTeamChat) as any;
      const dmLog: { user: string; payload: any }[] = [];
      const failedPlanDMs = new Set<string>();
      const dmUser = (id: string) => ({
        id,
        bot: false,
        send: async (payload: any) => {
          assertDiscordMessagePayload(payload);
          dmLog.push({ user: id, payload });
          if (typeof payload === "string" && failedPlanDMs.has(id))
            throw new Error("Synthetic teammate DM unavailable");
          return { edit: async () => ({}) };
        },
      });
      const client = { users: { fetch: async (id: string) => dmUser(id) } };

      (prismaClient.profile as any).findUnique = async () => null;

      // Minimal prisma + Mojang stubs for registration and player lookup
      const nameToUUID = new Map<string, string>();
      const idToPlayer = new Map<string, any>();
      (MojangAPI as any).usernameToUUID = async (name: string) => {
        const uuid = Buffer.from(name)
          .toString("hex")
          .padEnd(32, "0")
          .slice(0, 32);
        nameToUUID.set(name, uuid);
        return uuid;
      };
      (MojangAPI as any).uuidToUsername = async (uuid: string) => {
        for (const [name, id] of nameToUUID) if (id === uuid) return name;
        return null;
      };
      (prismaClient as any).player.findFirst = async ({ where }: any) => {
        const ident =
          where?.OR?.[0]?.discordSnowflake || where?.OR?.[1]?.latestIGN?.equals;
        for (const p of Array.from(idToPlayer.values())) {
          if (
            p.discordSnowflake === ident ||
            p.latestIGN?.toLowerCase() === String(ident).toLowerCase()
          )
            return p;
        }
        return null;
      };
      (prismaClient as any).player.findRaw = async ({ filter }: any) => {
        const regex = new RegExp(
          filter.$or[0].primaryMinecraftAccount.$regex,
          "i"
        );
        return [...idToPlayer.values()].filter(
          (p) =>
            p.id !== filter._id?.$ne &&
            [p.primaryMinecraftAccount, ...p.minecraftAccounts].some((name) =>
              regex.test(name ?? "")
            )
        );
      };
      (prismaClient as any).player.findUnique = async ({ where }: any) => {
        if (where.discordSnowflake)
          return idToPlayer.get(where.discordSnowflake) || null;
        if (where.id)
          return (
            Array.from(idToPlayer.values()).find(
              (p: any) => p.id === where.id
            ) || null
          );
        return null;
      };
      (prismaClient as any).player.byDiscordSnowflake = async (id: string) =>
        idToPlayer.get(id) || null;
      (prismaClient as any).player.create = async ({ data }: any) => {
        const record = {
          id: `db-${data.discordSnowflake}`,
          discordSnowflake: data.discordSnowflake,
          minecraftAccounts: [],
          latestIGN: data.latestIGN ?? null,
          primaryMinecraftAccount: null,
        };
        idToPlayer.set(record.discordSnowflake, record);
        return record;
      };
      (prismaClient as any).player.update = async ({ where, data }: any) => {
        const rec =
          idToPlayer.get(where.id) ||
          Array.from(idToPlayer.values()).find((p: any) => p.id === where.id);
        if (rec) Object.assign(rec, data);
        return rec;
      };
      (prismaClient as any).$transaction = async (work: any) =>
        work({
          player: {
            findRaw: (args: any) => prismaClient.player.findRaw(args),
            findUnique: (args: any) => prismaClient.player.findUnique(args),
            update: (args: any) => prismaClient.player.update(args),
          },
          eventSignup: { findMany: async () => [] },
          standaloneEvent: { findMany: async () => [] },
        });
      (prismaClient as any).playerPunishment = {
        findFirst: async () => null,
        findMany: async () => [],
        updateMany: async () => ({ count: 0 }),
        update: async () => {},
      };
      (prismaClient as any).season = {
        findFirst: async () => ({ id: "season1", number: 1, isActive: true }),
        findUnique: async () => ({ id: "season1", number: 1 }),
      };
      (prismaClient as any).playerStats = {
        findUnique: async () => ({
          seasonId: "season1",
          wins: 0,
          losses: 0,
          elo: 1000,
          winStreak: 0,
          loseStreak: 0,
          biggestWinStreak: 0,
          biggestLosingStreak: 0,
        }),
        create: async ({ data }: any) => ({ ...data }),
        update: async ({ where, data }: any) => ({ where, ...data }),
        findMany: async () => [],
        groupBy: async () => [],
      };

      // Exercise the real registration path against the in-memory Prisma delegates.
      const game = CurrentGameManager.getCurrentGame();
      game.reset();
      const announcement = new AnnouncementCommand();
      const announce = async (scenario = "none") => {
        const preview = createChatInputInteraction(organiser.id, {
          guild,
          member: organiser,
          subcommand: "start",
          channelId: config.channels.gameFeed,
          strings: {
            map: "duelstal",
            when: new Date(
              Date.now() + (scenario === "none" ? 10 : 45) * 60_000
            ).toISOString(),
            scenario,
            banned_classes: "none",
            modifiers: "default",
            doubleelo: "no",
            organiser: "TestOrganiser",
            host: "TestHost",
          },
        });
        preview.editReply = (async (payload: any) => {
          preview.replies.push({ payload });
          return Channels.gameFeed.send(payload);
        }) as any;
        await announcement.execute(preview);
        assert(
          !game.announced && !!game.announcementPreviewMessage,
          "Actual preview does not publish the match"
        );
        const row = preview.replies.at(-1)?.payload.components[0].toJSON();
        const confirm = row.components.find(
          (component: any) =>
            component.custom_id === "announcement-confirm-noping"
        );
        assert(!!confirm, "Preview exposes no-ping confirmation");
        const click = createControlInteraction(
          "button",
          confirm.custom_id,
          organiser.id,
          {
            guild,
            member: organiser,
            channelId: config.channels.gameFeed,
          }
        );
        click.message = game.announcementPreviewMessage;
        await announcement.handleButtonPress(click);
        assert(
          game.announced && !!game.announcementMessage,
          "Actual publication creates authoritative announcement"
        );
        const registration = posts
          .filter(
            (post) =>
              post.channel === config.channels.registration &&
              post.payload.components
          )
          .at(-1);
        assert(
          !!registration,
          "Announcement delivers real registration controls"
        );
        const registerId = registration!.payload.components[0]
          .toJSON()
          .components.find(
            (component: any) => component.label === "Register"
          ).custom_id;
        assert(
          registerId.endsWith(game.getLifecycleToken()),
          "Registration binds the announced lifecycle"
        );
        return registerId;
      };
      const registry = new CommandHandler();
      registry.loadCommands();
      const discover = async (
        member: FakeGuildMember,
        topic: string,
        path: string
      ) => {
        const help = createChatInputInteraction(member.id, { guild, member });
        await registry.helpCommand.execute(help);
        const menu =
          help.replies[0].payload.components[0].toJSON().components[0];
        assert(
          menu.options.some((option: any) => option.value === topic),
          "Help offers the appropriate task"
        );
        const select = createControlInteraction(
          "string-select",
          menu.custom_id,
          member.id,
          { guild, member, values: [topic] }
        );
        await registry.helpCommand.handleSelectMenu(select);
        const fields = select.replies.at(-1)?.payload.embeds[0].toJSON().fields;
        assert(
          fields.some((field: any) => field.name === "/" + path),
          "Help leads to actual registered handler"
        );
      };
      await discover(organiser, "organise", "announce start");
      const oldRegistration = await announce();
      await discover(players[0], "play", "register");

      // Step 2: Register 10 unique players
      const register = new RegisterCommand(new TeamCommand());
      for (let i = 0; i < players.length; i++) {
        const user = players[i];
        const ign = playerNames[i];
        const interaction = createChatInputInteraction(user.id, {
          guild,
          channelId: config.channels.registration,
          strings: { ingamename: ign },
        });
        if (i === 0) {
          const click = createControlInteraction(
            "button",
            oldRegistration,
            user.id,
            {
              guild,
              member: user,
              channelId: config.channels.registration,
            }
          );
          await register.handleButtonPress(click);
          const modal = click.replies.at(-1)?.payload.toJSON();
          const submit = createControlInteraction(
            "modal",
            modal.custom_id,
            user.id,
            {
              guild,
              member: user,
              channelId: config.channels.registration,
              fields: { ign },
            }
          );
          await register.handleModalSubmit(submit);
        } else {
          await register.execute(interaction);
        }
      }
      assert(
        game.getPlayers().length === 10,
        "10 players should be registered"
      );

      // Step 4: Organiser sets two players to captain (BLUE and RED)
      const captainCmd = new CaptainCommand(new TeamCommand());
      const cap1 = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser as any,
        strings: { user: playerNames[0], team: "blue" },
      });
      await captainCmd.execute(cap1);
      const cap2 = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser as any,
        strings: { user: playerNames[1], team: "red" },
      });
      await captainCmd.execute(cap2);
      assert(
        !!game.getCaptainOfTeam("BLUE") && !!game.getCaptainOfTeam("RED"),
        "Both teams have captains"
      );

      // Step 5: Organiser generates random teams and accepts via button
      const teamCmd = new TeamCommand();
      const gen = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser as any,
        strings: { method: "random" },
        subcommand: "generate",
      });
      await teamCmd.execute(gen);
      assert(teamCmd.isTeamPickingSessionActive(), "Team preview generated");
      const accept = createButtonInteraction(
        "random-team-accept",
        "",
        organiser.id,
        guild
      );
      await teamCmd.handleButtonPress({
        ...accept,
        update: async () => {},
        followUp: async () => {},
      } as any);
      assert(
        game.hasFinalizedPlayableTeams(),
        "Team acceptance commits the selection method"
      );
      assert(
        game.teams.RED.length === 5 && game.teams.BLUE.length === 5,
        "All ten players are assigned"
      );

      // Follow the registered command into the real private panel, then start
      // using its emitted control rather than a synthetic slash mutation.
      const registered = new RegisteredCommand();
      const status = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser,
        channelId: config.channels.gameFeed,
      });
      await registered.execute(status);
      const findButton = (payload: any, label: string): string => {
        assert(payload.components.length <= 5, "Discord action row limit");
        const controls = payload.components.flatMap((row: any) => {
          const data = row.toJSON();
          assert(data.components.length <= 5, "Discord component limit");
          return data.components;
        });
        const button = controls.find((c: any) => c.label === label);
        assert(button?.custom_id, `Expected ${label} control`);
        assert(button.custom_id.length <= 100, "Discord custom ID limit");
        return button.custom_id;
      };
      const panelId = findButton(
        status.replies[0].payload,
        "Game Status & Actions"
      );
      const control = (id: string) =>
        createControlInteraction("button", id, organiser.id, {
          guild,
          member: organiser,
          channelId: config.channels.gameFeed,
        });
      const openPanel = async () => {
        const i = control(panelId);
        await registered.handleButtonPress(i);
        return i.replies.at(-1)?.payload;
      };
      const plans = new CaptainPlanDMManager();
      const gameCmd = new GameCommand(plans);
      const need = new NeedCommand(teamCmd, plans);
      const planCommand = new PlanCommand();
      const ready = await openPanel();
      assert(
        ready.embeds[0].toJSON().title.includes("Teams ready"),
        "Panel sees slash-generated teams"
      );
      const startId = findButton(ready, "Start Game");
      const startControl = control(startId);
      startControl.client = client;
      await gameCmd.handleButtonPress(startControl);
      assert(
        game.getGameStartStatus() === "started",
        "Panel starts the authoritative game"
      );
      const running = await openPanel();
      assert(
        running.embeds[0].toJSON().title.includes("Game in progress"),
        "Panel refresh reflects start"
      );

      // Captains and team roles are assigned by CaptainCommand already
      const blueCaptain = game.getCaptainOfTeam("BLUE")!;
      let redCaptain = game.getCaptainOfTeam("RED")!;

      // Captain journey: discover the actual controls, confirm a private
      // plan, inspect a vacancy, replace a missing player and return to status.
      const captainId = redCaptain.discordSnowflake;
      await discover(
        players.find((player) => player.id === captainId)!,
        "captain",
        "registered"
      );
      const captainMember = await guild.members.fetch(captainId);
      const captainControl = (
        id: string,
        user = captainId,
        channelId = config.channels.redTeamChat
      ) => {
        const i = createControlInteraction("button", id, user, {
          guild,
          member: guild.members.cache.get(user),
          channelId,
        });
        i.client = client;
        return i;
      };
      const captainPanel = async () => {
        const i = captainControl(panelId);
        await registered.handleButtonPress(i);
        return i.replies.at(-1)?.payload;
      };
      const firstCaptainPanel = await captainPanel();
      assert(
        firstCaptainPanel.embeds[0]
          .toJSON()
          .fields.some((f: any) => f.value === "Red team • Captain"),
        "Captain sees authoritative team context"
      );
      const planOpen = findButton(firstCaptainPanel, "Prepare Plan");
      const openPlan = captainControl(planOpen);
      await planCommand.handleButtonPress(openPlan);
      let selection = openPlan.replies.at(-1)?.payload;
      assert(
        selection.content.includes("Choose the Bunker"),
        "Plan is discoverable"
      );
      const originalTeammates = game.teams.RED.filter((p) => !p.captain);
      const wrongTeam = captainControl(
        planOpen,
        captainId,
        config.channels.blueTeamChat
      );
      await planCommand.handleButtonPress(wrongTeam);
      assert(
        !wrongTeam.replies.at(-1)?.payload.components,
        "Wrong team cannot prepare"
      );
      // Follow all three role selectors and confirm the actual preview.
      for (const player of game.teams.RED.slice(0, 3)) {
        const select = selection.components[0].toJSON().components[0];
        assert(select.options.length <= 25, "Plan selector fits Discord");
        const i = createControlInteraction(
          "string-select",
          select.custom_id,
          captainId,
          {
            guild,
            member: captainMember,
            channelId: config.channels.redTeamChat,
            values: [player.discordSnowflake],
          }
        );
        i.editReply = async (payload: any) => {
          i.replies.push({ type: "editReply", payload });
          return { id: "plan-preview" };
        };
        await planCommand.handleSelectMenu(i);
        selection = i.replies.at(-1)?.payload;
      }
      const previewId = findButton(selection, "Confirm");
      const foreign = captainControl(
        previewId,
        originalTeammates[0].discordSnowflake
      );
      foreign.message.id = "plan-preview";
      await planCommand.handleButtonPress(foreign);
      assert(
        foreign.replies.at(-1)?.payload.content.includes("no longer available"),
        "Foreign preview rejected"
      );
      const confirmPlan = captainControl(previewId);
      confirmPlan.message.id = "plan-preview";
      await planCommand.handleButtonPress(confirmPlan);
      assert(
        confirmPlan.replies.at(-1)?.payload.content === "Plan confirmed!",
        "Team plan confirmed"
      );
      const privateText = "Hold mid together, then rotate defenders to base.";
      assert(
        await gameCmd.handleDM({
          author: dmUser(captainId),
          guild: null,
          content: privateText,
          attachments: { size: 0 },
        } as any),
        "Actual captain DM accepted"
      );
      const dmPreview = dmLog
        .slice()
        .reverse()
        .find((entry) => entry.user === captainId && entry.payload.components);
      const dmConfirm = findButton(dmPreview?.payload, "Confirm");
      const dmClick = captainControl(dmConfirm);
      dmClick.guild = null;
      dmClick.guildId = null;
      await gameCmd.handleButtonPress(dmClick);
      assert(
        dmLog
          .filter(
            (entry) =>
              typeof entry.payload === "string" &&
              entry.payload.includes(privateText)
          )
          .map((entry) => entry.user)
          .sort()
          .join() ===
          originalTeammates
            .map((p) => p.discordSnowflake)
            .sort()
            .join(),
        "Private plan delivered once to exactly the current teammates"
      );
      const missing = originalTeammates[0];
      const voice = new FakeVoiceChannel(config.channels.redTeamVC, "red");
      Object.assign(voice, {
        members: new Map(
          game.teams.RED.filter((p) => p !== missing).map((p) => [
            p.discordSnowflake,
            guild.members.cache.get(p.discordSnowflake),
          ])
        ),
      });
      guild.addChannel(voice);
      const attendance = new MissingCommand();
      const check = captainControl(
        findButton(firstCaptainPanel, "Check Attendance")
      );
      await attendance.handleButtonPress(check);
      assert(
        check.replies
          .at(-1)
          ?.payload.content.includes(`<@${missing.discordSnowflake}>`),
        "Attendance identifies absent teammate"
      );
      assert(
        check.replies.at(-1)?.payload.allowedMentions.users.length === 0,
        "Private attendance does not ping"
      );
      const playerCommand = new PlayerCommand(plans);
      await playerCommand.execute(
        createChatInputInteraction(organiser.id, {
          guild,
          member: organiser,
          subcommand: "remove",
          strings: { player: missing.ignUsed ?? null },
        })
      );
      assert(
        !game.getPlayers().includes(missing),
        "Absent player removed through actual operation"
      );
      const replacement = new FakeGuildMember("p-replacement");
      guild.addMember(replacement);
      await register.execute(
        createChatInputInteraction(replacement.id, {
          guild,
          channelId: config.channels.registration,
          strings: { ingamename: "Replacement" },
        })
      );
      assert(
        game.teams.UNDECIDED.some((p) => p.discordSnowflake === replacement.id),
        "Late registration is authoritative"
      );
      const request = captainControl(
        findButton(await captainPanel(), "Request a Player")
      );
      await need.handleButtonPress(request);
      const recruitment = posts.filter(
        (post) =>
          post.payload.components?.[0]?.toJSON?.().components[0]?.label ===
          "Join RED"
      );
      assert(
        recruitment.length === 2,
        "One recruitment published to both channels"
      );
      const join = captainControl(
        findButton(recruitment[0].payload, "Join RED"),
        replacement.id,
        config.channels.registration
      );
      join.message = recruitment[0].message;
      join.editReply = async () => {
        throw new Error("Synthetic lost join response");
      };
      await need.handleButtonPress(join);
      assert(
        game.teams.RED.some((p) => p.discordSnowflake === replacement.id),
        "Recruitment mutates real roster despite lost response"
      );
      assert(
        game.getPlayers().length === 10,
        "Replacement preserves ten-player match"
      );
      assert(
        dmLog.some(
          (entry) =>
            entry.user === replacement.id &&
            typeof entry.payload === "string" &&
            entry.payload.includes(privateText)
        ),
        "Replacement receives latest confirmed plan"
      );
      assert(
        recruitment.every(
          (post) => post.message.lastEdit.components.length === 0
        ),
        "Both recruitment controls retired"
      );
      await need.handleButtonPress(join).catch(() => {});
      assert(
        dmLog.filter(
          (entry) =>
            entry.user === replacement.id &&
            typeof entry.payload === "string" &&
            entry.payload.includes(privateText)
        ).length === 1,
        "Replay cannot duplicate plan delivery"
      );
      const resumed = await captainPanel();
      assert(
        resumed.embeds[0].toJSON().title.includes("Game in progress"),
        "Captain returns to same active game"
      );

      // Step 7: Two captains ban a class each
      const classCmd = new ClassbanCommand();
      const redChan = {
        id: config.channels.redTeamChat,
        send: async (_: any) => {},
      };
      const blueChan = {
        id: config.channels.blueTeamChat,
        send: async (_: any) => {},
      };
      const ban1 = createChatInputInteraction(redCaptain.discordSnowflake, {
        guild,
        channelId: config.channels.redTeamChat,
        channel: redChan as any,
        strings: { class: "scout" },
        member: (await guild.members.fetch(redCaptain.discordSnowflake)) as any,
        subcommand: "ban",
      });
      await classCmd.execute(ban1);
      const ban2 = createChatInputInteraction(blueCaptain.discordSnowflake, {
        guild,
        channelId: config.channels.blueTeamChat,
        channel: blueChan as any,
        strings: { class: "transporter" },
        member: (await guild.members.fetch(
          blueCaptain.discordSnowflake
        )) as any,
        subcommand: "ban",
      });
      await classCmd.execute(ban2);
      assert(
        game.getTotalCaptainBans() > 0,
        "Captain class ban is authoritative"
      );

      // A captain change and a queued confirmation share the real roster
      // owner. Keep the old preview and recruitment message across the change.
      const obsoleteText = "Obsolete late plan must never be delivered.";
      assert(
        await gameCmd.handleDM({
          author: dmUser(captainId),
          guild: null,
          content: obsoleteText,
          attachments: { size: 0 },
        } as any),
        "Former captain has an outstanding late plan"
      );
      const obsoletePlan = plans.buttonIds.find((id) =>
        id.startsWith(`plan-confirm-all:${captainId}:`)
      )!;
      assert(!!obsoletePlan, "An actual outstanding preview exists");
      const oldRequestId = findButton(await captainPanel(), "Request a Player");
      await need.handleButtonPress(captainControl(oldRequestId));
      const openVacancy = posts.filter(
        (post) =>
          post.payload.components?.[0]?.toJSON?.().components[0]?.label ===
            "Join RED" && !post.message.lastEdit
      );
      assert(openVacancy.length === 2, "A team vacancy is outstanding");
      const rosterBeforeReplacement = game.teams.RED.map(
        (p) => p.discordSnowflake
      )
        .sort()
        .join();
      const nextCaptain = game.teams.RED.find(
        (p) => !p.captain && p.discordSnowflake !== replacement.id
      )!;
      const changeCaptain = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser,
        subcommand: "set",
        strings: { user: nextCaptain.ignUsed ?? null, team: "red" },
      });
      const { promise: replacementDMEntered, release: reachedReplacementDM } =
        deferred();
      const { promise: replacementDMGate, release: releaseReplacementDM } =
        deferred();
      Object.assign(changeCaptain, {
        client: {
          users: {
            fetch: async (id: string) => {
              if (id === nextCaptain.discordSnowflake) {
                reachedReplacementDM();
                await replacementDMGate;
              }
              return dmUser(id);
            },
          },
        },
      });
      const replacing = new CaptainCommand(teamCmd).execute(changeCaptain);
      let replacementInProgress = false;
      try {
        replacementInProgress = await Promise.race([
          replacementDMEntered.then(() => true),
          replacing.then(() => false),
        ]);
        assert(
          replacementInProgress,
          "Replacement is awaiting Discord after roster commitment"
        );
        assert(
          game.getCaptainOfTeam("RED") === nextCaptain,
          "New captain already owns the roster"
        );
        const obsoleteClick = captainControl(obsoletePlan);
        obsoleteClick.guild = null;
        obsoleteClick.guildId = null;
        const confirmingOld = gameCmd.handleButtonPress(obsoleteClick);
        await Promise.resolve();
        releaseReplacementDM();
        await Promise.all([replacing, confirmingOld]);
      } finally {
        releaseReplacementDM();
        await replacing;
      }
      assert(
        !dmLog.some(
          (entry) =>
            typeof entry.payload === "string" &&
            entry.payload.includes(obsoleteText)
        ),
        "Queued former-captain confirmation cannot deliver obsolete content"
      );
      assert(
        game.teams.RED.map((p) => p.discordSnowflake)
          .sort()
          .join() === rosterBeforeReplacement &&
          game.getCaptainOfTeam("RED") === nextCaptain &&
          !redCaptain.captain,
        "Actual replacement preserves team membership and transfers authority"
      );
      const cancelId = findButton(openVacancy[0].payload, "Cancel request");
      const formerCancel = captainControl(cancelId);
      formerCancel.message = openVacancy[0].message;
      await need.handleButtonPress(formerCancel);
      assert(
        !openVacancy[0].message.lastEdit,
        "Former captain cannot cancel the team vacancy"
      );
      const formerRequest = captainControl(oldRequestId);
      await need.handleButtonPress(formerRequest);
      assert(
        formerRequest.replies.at(-1)?.payload.includes("Only organisers"),
        "Former captain cannot open recruitment"
      );
      const newCancel = captainControl(cancelId, nextCaptain.discordSnowflake);
      newCancel.message = openVacancy[0].message;
      await need.handleButtonPress(newCancel);
      assert(
        openVacancy.every(
          (post) => post.message.lastEdit?.components.length === 0
        ),
        "New captain can retire the team-owned vacancy"
      );

      // The replacement can confirm a plan even when one teammate has DMs
      // disabled. Keep the ordinary policy: attempt everyone once, warn only
      // about failed recipients, capture the confirmed plan and reject replay.
      const newPlan =
        "**Mid Blocks Plan**\nHold mid together.\n**Game Plan**\nRotate defenders to the base.";
      const failedRecipient = captainId;
      failedPlanDMs.add(failedRecipient);
      const publicStart = sent.length;
      assert(
        await gameCmd.handleDM({
          author: dmUser(nextCaptain.discordSnowflake),
          guild: null,
          content: newPlan,
          attachments: { size: 0 },
        } as any),
        "Replacement owns the new plan session"
      );
      const newConfirm = plans.buttonIds.find((id) =>
        id.startsWith(`plan-confirm:${nextCaptain.discordSnowflake}:`)
      )!;
      const newClick = captainControl(newConfirm, nextCaptain.discordSnowflake);
      newClick.guild = null;
      newClick.guildId = null;
      await gameCmd.handleButtonPress(newClick);
      failedPlanDMs.delete(failedRecipient);
      await gameCmd.handleButtonPress(newClick);
      const newAttempts = dmLog.filter(
        (entry) =>
          typeof entry.payload === "string" && entry.payload.includes(newPlan)
      );
      assert(
        newAttempts
          .map((entry) => entry.user)
          .sort()
          .join() ===
          game.teams.RED.filter((p) => p !== nextCaptain)
            .map((p) => p.discordSnowflake)
            .sort()
            .join(),
        "All and only current teammates attempted once, even after replay"
      );
      assert(
        !newAttempts.some((entry) => entry.user === missing.discordSnowflake),
        "Departed player receives no new plan"
      );
      assert(
        newClick.replies.some((reply: any) =>
          reply.payload?.content?.includes("Failed to DM 1")
        ),
        "Captain receives accurate private partial-delivery result"
      );
      assert(
        game.redTeamPlan?.gamePlan === "Rotate defenders to the base." &&
          game.redTeamPlan.source === "DM",
        "Authoritative capture records the replacement plan"
      );
      assert(
        sent
          .slice(publicStart)
          .some(
            (payload) =>
              typeof payload === "string" &&
              payload.includes(`<@${failedRecipient}>`)
          ) &&
          !sent
            .slice(publicStart)
            .some((payload) =>
              JSON.stringify(payload).includes("Rotate defenders to the base.")
            ),
        "Only failed-recipient guidance, never plan text, reaches team chat"
      );
      redCaptain = nextCaptain;

      // Step 8: Organiser ends game
      const end = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser as any,
        subcommand: "end",
      });
      await gameCmd.execute(end);
      assert(
        CurrentGameManager.getCurrentGame().isFinished === true,
        "Game should be marked finished"
      );

      // Step 9: Captains vote MVPs for teammates on their own channels
      const mvpCmd = new MVPCommand();
      const ensureTeammate = (team: "RED" | "BLUE") => {
        const teamArr = game.getPlayersOfTeam(team);
        let target = teamArr.find((p) => !p.captain);
        if (!target) {
          const otherTeam = team === "RED" ? "BLUE" : "RED";
          const otherArr = game.getPlayersOfTeam(otherTeam);
          const undecided = game.getPlayersOfTeam("UNDECIDED");
          if (undecided.length > 0) {
            const moved = undecided.shift()!;
            game.teams[team].push(moved as any);
            target = moved as any;
          } else if (otherArr.find((p) => !p.captain)) {
            const moved = otherArr.find((p) => !p.captain)!;
            game.teams[otherTeam] = otherArr.filter((p) => p !== moved) as any;
            game.teams[team].push(moved as any);
            target = moved as any;
          }
        }
        return target!;
      };
      const blueVoteTarget = ensureTeammate("BLUE");
      const redVoteTarget = ensureTeammate("RED");

      const mvp1 = createChatInputInteraction(blueCaptain.discordSnowflake, {
        guild,
        channelId: config.channels.blueTeamChat,
        strings: { player: blueVoteTarget.ignUsed ?? null },
        subcommand: "vote",
      });
      await mvpCmd.execute(mvp1);
      const mvp2 = createChatInputInteraction(redCaptain.discordSnowflake, {
        guild,
        channelId: config.channels.redTeamChat,
        strings: { player: redVoteTarget.ignUsed ?? null },
        subcommand: "vote",
      });
      await mvpCmd.execute(mvp2);
      assert(
        game.hasVotedMvp(blueCaptain.discordSnowflake),
        "Blue MVP vote recorded"
      );
      assert(
        game.hasVotedMvp(redCaptain.discordSnowflake),
        "Red MVP vote recorded"
      );

      // Step 10: Organiser sets winner BLUE
      const winnerCmd = new WinnerCommand();
      const win = createChatInputInteraction(organiser.id, {
        guild,
        member: organiser as any,
        strings: { team: "BLUE" },
        subcommand: "set",
      });
      await winnerCmd.execute(win);
      await winnerCmd.handleButtonPress({
        customId: "winner_confirm_yes",
        guild,
        guildId: guild.id,
        channelId: win.channelId,
        message: { id: "msg-1" },
        user: { id: organiser.id },
        update: async (_payload: any) => {},
        reply: async (_payload: any) => {},
      } as any);
      assert(game.gameWinner === "BLUE", "Winner should be BLUE");

      // Step 11: Organiser shuts the game down
      process.exit = ((code?: number) => {
        console.log("Intercepted exit", code);
      }) as any;
      let saves = 0;
      let cleanupCheckpoints = 0;
      const completedMatch = game.gameId ?? game.getLifecycleToken();
      const registrationTransaction = prismaClient.$transaction;
      const persistedPlayers = [...idToPlayer.values()].map(
        ({ id, discordSnowflake }) => ({ id, discordSnowflake })
      );
      const match = createMatchPersistenceFixture({
        players: persistedPlayers,
        stats: await Promise.all(
          persistedPlayers.map(async ({ id }) => ({
            ...(await prismaClient.playerStats.findUnique({
              where: {
                playerId_seasonId: { playerId: id, seasonId: "season1" },
              },
            }))!,
            id: `stats-${id}`,
            playerId: id,
          }))
        ),
        seasonId: "season1",
      });
      const expectedParticipants = (["RED", "BLUE"] as const).flatMap((team) =>
        game.teams[team].map((p) => ({
          playerId: p.playerId,
          team,
          captain: p.captain === true,
        }))
      );
      assert(expectedParticipants.length === 10, "Complete predecessor roster");
      // Keep the actual Prisma extension and match persistence operation.
      // Only the transaction delegates and durable lookup are controlled.
      (prismaClient as any).$transaction = async (work: any) => {
        const result = await match.store.transaction(work);
        saves++;
        return result;
      };
      (prismaClient as any).game.findUnique = async ({ where }: any) =>
        match.store.findCommitted(where.id);
      (prismaClient as any).game.updateMany = async ({ where, data }: any) => {
        assert(
          where.id === completedMatch &&
            where.cleanupState === "PENDING" &&
            data.cleanupState === "COMPLETE",
          "Exact predecessor cleanup checkpoint is retired"
        );
        const marked = match.markCleanup({ where, data });
        if (marked.count === 1) cleanupCheckpoints++;
        return marked;
      };
      SeasonService.afterGameSaved = async () => {};
      const review = control(
        findButton(await openPanel(), "Review Finalisation")
      );
      await gameCmd.handleButtonPress(review);
      assert(saves === 0, "Opening finalisation does not persist");
      const confirm = findButton(
        review.replies.at(-1)?.payload,
        "Confirm Save & Cleanup"
      );
      await organiser.roles.remove(organiserRole);
      await gameCmd.handleButtonPress(control(confirm));
      assert(
        saves === 0 && game.isFinished && game.gameWinner === "BLUE",
        "Revoked organiser cannot finalise the reviewed result"
      );
      await organiser.roles.add(organiserRole);
      makeRoleManagerLike(organiser.roles);
      const renewed = control(
        findButton(await openPanel(), "Review Finalisation")
      );
      await gameCmd.handleButtonPress(renewed);
      const renewedConfirm = findButton(
        renewed.replies.at(-1)?.payload,
        "Confirm Save & Cleanup"
      );
      const finalClick = control(renewedConfirm);
      const originalFinalEdit = finalClick.editReply;
      let lostCompletion = 0;
      let privateFollowup: any;
      finalClick.editReply = async (payload: any) => {
        if (cleanupCheckpoints === 1) {
          lostCompletion++;
          throw new Error("Synthetic lost finalisation completion response");
        }
        return originalFinalEdit(payload);
      };
      finalClick.followUp = async (payload: any) => {
        privateFollowup = payload;
      };

      // Use the actual predecessor builders and feed owner. A send is already
      // in Discord when its acknowledgement is delayed through finalisation.
      gameFeed.removeAllFeedMessages();
      await addRegisteredPlayersFeed(Channels.gameFeed);
      await addTeamsGameFeed(Channels.gameFeed);
      const feedChannel = Channels.gameFeed;
      const ordinaryFeedSend = feedChannel.send.bind(feedChannel);
      const { promise: feedEntered, release: enterFeed } = deferred();
      const { promise: feedGate, release: releaseFeed } = deferred();
      let predecessorMessage: any;
      feedChannel.send = (async (payload: any) => {
        const message = await ordinaryFeedSend(payload);
        if (
          !predecessorMessage &&
          payload.embeds?.[0]?.toJSON().title.startsWith("Registered Players")
        ) {
          predecessorMessage = message;
          enterFeed();
          await feedGate;
        }
        return message;
      }) as typeof feedChannel.send;
      const oldFeed = gameFeed.startFeed(feedChannel);
      let successorRegistration = "";
      let successorToken = "";
      const successorStart = posts.length;
      try {
        await feedEntered;
        await gameCmd.handleButtonPress(finalClick);
        assert(
          saves === 1 && cleanupCheckpoints === 1,
          "Result saved and cleanup checkpointed once"
        );
        const committed = match.state();
        const saved = committed.games[completedMatch];
        assert(
          Object.keys(committed.games).length === 1 &&
            saved?.finished &&
            saved.winner === "BLUE" &&
            saved.cleanupState === "COMPLETE" &&
            !!saved.cleanupCompletedAt &&
            !!saved.persistenceFingerprint,
          "Exact match result and completed cleanup are durable"
        );
        assert(
          saved.participantsIGNs.length === 10 &&
            committed.participations.length === 10 &&
            expectedParticipants.every((expected) =>
              committed.participations.some(
                (row) =>
                  row.gameId === completedMatch &&
                  row.playerId === expected.playerId &&
                  row.team === expected.team &&
                  row.captain === expected.captain
              )
            ),
          "Real persistence stores the exact ten-player roster and captains"
        );
        assert(
          saved.eloRated === false &&
            committed.histories.length === 0 &&
            expectedParticipants.every(({ playerId, team }) => {
              const stats = committed.stats[playerId];
              return (
                stats.elo === 1000 &&
                stats.wins === (team === "BLUE" ? 1 : 0) &&
                stats.losses === (team === "RED" ? 1 : 0)
              );
            }),
          "Actual low-attendance result updates statistics without Elo history"
        );
        assert(
          !committed.participations.some(
            (row) => row.playerId === missing.playerId
          ) &&
            (saved.redTeamPlan as any)?.gamePlan ===
              "Rotate defenders to the base.",
          "Departed player excluded and current captain plan persisted"
        );
        assert(
          lostCompletion === 1 &&
            privateFollowup?.flags === MessageFlags.Ephemeral &&
            /saved.*cleanup complete/i.test(privateFollowup.content),
          "Lost committed response recovers privately with accurate completion guidance"
        );
        assert(!game.announced, "Successful cleanup retires the match");
        const reopened = createChatInputInteraction(organiser.id, {
          guild,
          member: organiser,
        });
        await registered.execute(reopened);
        assert(
          reopened.replies[0].payload.flags === MessageFlags.Ephemeral &&
            /No players/.test(reopened.replies[0].payload.content),
          "Reopening current state shows the predecessor is retired"
        );
        await gameCmd.handleButtonPress(control(renewedConfirm));
        assert(
          saves === 1 &&
            cleanupCheckpoints === 1 &&
            JSON.stringify(match.state()) === JSON.stringify(committed),
          "Committed confirmation replay cannot repeat save or cleanup"
        );
        prismaClient.$transaction = registrationTransaction;
        prismaClient.game.findUnique = origFindGame;
        prismaClient.game.updateMany = origMarkCleanup;
        successorRegistration = await announce("mystery-dungeon");
        successorToken = game.getLifecycleToken();
      } finally {
        releaseFeed();
        await oldFeed;
        feedChannel.send = ordinaryFeedSend;
      }
      assert(
        predecessorMessage.deleted,
        "Late predecessor publication is removed by the original feed owner"
      );
      const successorFeeds = posts
        .slice(successorStart)
        .filter(
          (post) =>
            post.message !== predecessorMessage &&
            post.channel === config.channels.gameFeed &&
            post.payload.embeds?.some((embed: any) =>
              /^(Registered Players|Current Teams)/.test(
                embed.toJSON().title ?? ""
              )
            )
        );
      assert(
        successorFeeds.length >= 2 &&
          successorFeeds.every((post) => !post.message.deleted),
        "Replacement feed publications survive obsolete send completion"
      );
      assert(
        successorFeeds.some((post) =>
          JSON.stringify(post.payload.components).includes(successorToken)
        ),
        "Successor feed controls retain current lifecycle ownership"
      );
      assert(
        game.getLifecycleToken() === successorToken &&
          game.getPlayers().length === 0,
        "Late predecessor I/O cannot restore predecessor state"
      );
      assert(
        successorRegistration !== oldRegistration &&
          game.getPlayers().length === 0,
        "Actual successor has independent roster and controls"
      );
      const obsolete = createControlInteraction(
        "button",
        oldRegistration,
        players[0].id,
        {
          guild,
          member: players[0],
          channelId: config.channels.registration,
        }
      );
      await register.handleButtonPress(obsolete);
      assert(
        game.getPlayers().length === 0,
        "Old registration cannot enter successor"
      );
      const stale = await openPanel();
      assert(
        stale.content.includes("no longer active"),
        "Previous panel cannot adopt replacement"
      );
      await gameCmd.handleButtonPress(control(confirm));
      assert(saves === 1, "Replayed confirmation cannot persist replacement");

      // Continue the real successor through scenario registration, private
      // questionnaire, organiser progression and validated restart recovery.
      const scenarioPlayers = ["1002", "1003"].map((id) => {
        const member = new FakeGuildMember(id);
        guild.addMember(member);
        return member;
      });
      const scenarioSlash = (
        member: FakeGuildMember,
        subcommand: string,
        strings: Record<string, string> = {}
      ) => {
        const i = createChatInputInteraction(member.id, {
          guild,
          member,
          subcommand,
          strings,
          channelId: config.channels.registration,
        }) as any;
        i.options.getSubcommandGroup = () => "scenario";
        i.followUp = async (payload: any) => {
          i.replies.push({ type: "followUp", payload });
        };
        i.client = client;
        return i;
      };
      for (const [index, member] of scenarioPlayers.entries()) {
        const reg = scenarioSlash(member, "", {
          ingamename: `QuizPlayer${index}`,
        });
        await register.execute(reg);
        const prompt = reg.replies.find(
          (response: any) =>
            response.type === "followUp" && response.payload.components
        );
        assert(
          prompt?.payload.flags === MessageFlags.Ephemeral,
          "Real registration delivers private scenario prompt"
        );
      }
      assert(
        game.getPlayers().length === 2 && game.scenarios.phase === "collecting",
        "Real registrations reach collecting scenario"
      );
      const owner = scenarioPlayers[0];
      const reopen = scenarioSlash(owner, "open");
      await gameCmd.execute(reopen);
      let prompt = reopen.replies.at(-1)?.payload;
      assert(
        prompt.flags === MessageFlags.Ephemeral,
        "Actual scenario reopen is private"
      );
      let oldQuestion = "";
      for (const choice of [
        "answer:0:1",
        "answer:1:1",
        "answer:2:1",
        "answer:3:1",
        "answer:4:1",
        "submit",
      ]) {
        const id = prompt.components[0].toJSON().components[0].custom_id;
        if (!oldQuestion) oldQuestion = id;
        const i = createControlInteraction("string-select", id, owner.id, {
          guild,
          member: owner,
          values: [choice],
        });
        i.message.flags = { has: () => true };
        await routeScenarioInteraction(i);
        prompt = i.replies.at(-1)?.payload;
      }
      const collected = game.scenarios.snapshot()!;
      assert(
        collected.prompts?.find((entry) => entry.userId === owner.id)
          ?.status === "completed",
        "Actual questionnaire completes authoritative prompt"
      );
      const draftFixture = createEventDraftPersistenceFixture(
        guild.id,
        Channels.teamPicking.id
      );
      const draftService = new EventDraftService(draftFixture.db);
      const originalStartDraft = eventDraftService.startDraft;
      const originalGetDraft = eventDraftService.getActiveDraftByGuild;
      eventDraftService.startDraft = draftService.startDraft.bind(draftService);
      eventDraftService.getActiveDraftByGuild =
        draftService.getActiveDraftByGuild.bind(draftService);
      const startEvent = () =>
        teamCmd.startEventDraft({
          guildId: guild.id,
          eventId: "event",
          channelId: Channels.teamPicking.id,
          format: "SNAKE",
          orderedTeamIds: ["b", "a"],
          selectedQuestionIds: [],
        });
      try {
        const owningDraft = await startEvent();
        const before = JSON.stringify(draftFixture.state());
        const blockedDashboard = scenarioSlash(organiser, "status");
        await gameCmd.execute(blockedDashboard);
        const blockedStage = createControlInteraction(
          "button",
          findButton(
            blockedDashboard.replies.at(-1)?.payload,
            "Generate Teams"
          ),
          organiser.id,
          { guild, member: organiser }
        );
        blockedStage.followUp = async (payload: any) => {
          blockedStage.replies.push({ payload });
        };
        await routeScenarioInteraction(blockedStage);
        await teamCmd.runRosterOperation(async () => {});
        assert(
          !teamCmd.isTeamPickingSessionActive() &&
            game.scenarios.phase === "needs_review",
          "Real scenario team generation cannot take a persisted event draft's picking channel"
        );
        assert(
          JSON.stringify(draftFixture.state()) === before,
          "Blocked scenario leaves saved event owner and draft unchanged"
        );
        assert(
          JSON.stringify(game.scenarios.snapshot()?.data.quizzes) ===
            JSON.stringify(collected.data.quizzes),
          "Blocked proposal preserves private submitted answers"
        );
        await draftService.cancel(draftFixture.control(owningDraft.draft));
        assert(
          !(await draftService.getActiveDraftByGuild(guild.id)),
          "Real cancellation releases durable picking ownership"
        );
        const resume = scenarioSlash(organiser, "resume");
        await gameCmd.execute(resume);
        assert(
          game.scenarios.phase === "collecting",
          "Authorised scenario review allows fresh stage"
        );
        const dashboard = scenarioSlash(organiser, "status");
        await gameCmd.execute(dashboard);
        const dashboardPayload = dashboard.replies.at(-1)?.payload;
        assert(
          dashboardPayload.flags === MessageFlags.Ephemeral,
          "Organiser dashboard is private"
        );
        const stageId = findButton(dashboardPayload, "Generate Teams");
        const stageControl = createControlInteraction(
          "button",
          stageId,
          organiser.id,
          { guild, member: organiser }
        );
        stageControl.followUp = async (payload: any) => {
          stageControl.replies.push({ payload });
        };
        await routeScenarioInteraction(stageControl);
        await teamCmd.runRosterOperation(async () => {});
        assert(
          game.scenarios.phase === "ready" &&
            teamCmd.isTeamPickingSessionActive(),
          "Organiser stage creates real uncommitted team proposal"
        );
        assert(
          game.teams.UNDECIDED.length === 2,
          "Proposal has not changed authoritative roster"
        );
        const persistedBefore = JSON.stringify(draftFixture.state());
        let eventBlocked = false;
        try {
          await startEvent();
        } catch (error) {
          eventBlocked = (error as Error).message.includes(
            "active Friendly War"
          );
        }
        assert(
          eventBlocked,
          "Actual scenario session prevents durable event draft acquisition"
        );
        assert(
          JSON.stringify(draftFixture.state()) === persistedBefore,
          "Rejected event start cannot replace cancelled run"
        );
        const prepared = game.scenarios.snapshot()!;
        await routeScenarioInteraction(stageControl);
        assert(
          JSON.stringify(game.scenarios.snapshot()) ===
            JSON.stringify(prepared),
          "Obsolete organiser progression cannot replay the stage"
        );
        const snapshot = createGameSnapshot(game, teamCmd);
        assert(
          snapshot.game.scenario?.phase === "ready" &&
            snapshot.game.scenario?.data.quizzes,
          "Validated snapshot retains submitted scenario data"
        );
        const scenarioToken = game.getLifecycleToken();
        await teamCmd.resetTeamPickingSession();
        game.reset();
        restoreGameSnapshot(snapshot, game);
        assert(
          game.getLifecycleToken() === scenarioToken &&
            game.scenarios.phase === "needs_review" &&
            game.getPlayers().length === 2,
          "Actual restart restoration pauses scenario and retains roster"
        );
        assert(
          JSON.stringify(game.scenarios.snapshot()?.data.quizzes) ===
            JSON.stringify(snapshot.game.scenario?.data.quizzes),
          "Recovery preserves private questionnaire"
        );
        const obsoleteQuestion = createControlInteraction(
          "string-select",
          oldQuestion,
          owner.id,
          { guild, member: owner, values: ["answer:0:0"] }
        );
        obsoleteQuestion.message.flags = { has: () => true };
        await routeScenarioInteraction(obsoleteQuestion);
        assert(
          JSON.stringify(game.scenarios.snapshot()?.data.quizzes) ===
            JSON.stringify(snapshot.game.scenario?.data.quizzes),
          "Recovered state rejects old private collector"
        );
        const cancel = scenarioSlash(organiser, "cancel");
        await gameCmd.execute(cancel);
        assert(
          game.scenarios.selectedId === null && game.getPlayers().length === 2,
          "Authorised recovery fallback preserves registrations"
        );
        const nextDraft = await startEvent();
        assert(
          nextDraft.draft.status === "ACTIVE" &&
            draftFixture.state().owner.activeDraftRunId ===
              nextDraft.draft.runId,
          "Scenario recovery cancellation releases shared picking admission"
        );
        await routeScenarioInteraction(stageControl);
        assert(
          draftFixture.state().owner.activeDraftRunId ===
            nextDraft.draft.runId && !teamCmd.isTeamPickingSessionActive(),
          "Obsolete scenario control cannot bypass replacement owner"
        );
        await draftService.cancel(draftFixture.control(nextDraft.draft));
      } finally {
        eventDraftService.startDraft = originalStartDraft;
        eventDraftService.getActiveDraftByGuild = originalGetDraft;
        rememberEventPickingChannel(guild.id, null);
      }
      game.reset();
    } finally {
      process.exit = origExit;
      (DiscordUtil as any).sendMessage = origSend;
      DiscordUtil.getGuildMember = origGetMember;
      (DiscordUtil as any).cleanUpAllChannelMessages = origClean;
      (DiscordUtil as any).moveToVC = origMoveToVC;
      (DiscordUtil as any).assignRole = origAssignRole;
      (DiscordUtil as any).batchRemoveRoleFromMembers = origBatchRem;
      (DiscordUtil as any).batchMoveMembersToChannel = origBatchMove;
      gameFeed.stopFeed(Channels.gameFeed);
      (Channels as any).gameFeed = origGameFeed;
      Channels.registration = origRegistration;
      Channels.announcements = origAnnouncements;
      Channels.teamPicking = origPicking;
      Channels.redTeamChat = origRedChat;
      Channels.blueTeamChat = origBlueChat;
      NeedCommand.instance = origNeed;
      CaptainPlanDMManager.instance = origPlans;
      TeamCommand.instance = origTeams;
      (prismaClient as any).playerPunishment = origPunishment;
      (prismaClient as any).season = origSeason;
      (prismaClient as any).playerStats = origStats;
      (MojangAPI as any).usernameToUUID = origUsernameToUUID;
      (MojangAPI as any).uuidToUsername = origUuidToUsername;
      (prismaClient as any).player.findFirst = origFindFirst;
      (prismaClient as any).player.findRaw = origFindRaw;
      (prismaClient as any).player.findUnique = origFindUnique;
      (prismaClient as any).player.byDiscordSnowflake = origByDiscord;
      (prismaClient as any).player.create = origCreate;
      (prismaClient as any).player.update = origUpdate;
      prismaClient.$transaction = origTransaction;
      prismaClient.game.findUnique = origFindGame;
      (prismaClient as any).game.updateMany = origMarkCleanup;
      SeasonService.afterGameSaved = origAfterGameSaved;
      PrismaUtils.getDisplayNameWithTitle = origDisplayName;
      prismaClient.profile.findUnique = origProfileLookup;
    }
  }));
