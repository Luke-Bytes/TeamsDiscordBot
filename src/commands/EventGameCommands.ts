import {
  AttachmentBuilder,
  type ChatInputCommandInteraction,
  type SlashCommandBuilder,
  type SlashCommandSubcommandBuilder,
} from "discord.js";
import type {
  EventGame,
  EventGameOutcome,
  EventGameStatus,
  Prisma,
  StandaloneEvent,
} from "@prisma/client";
import { eventGameService } from "../logic/EventGameService";
import { EventRequestError } from "../logic/EventRequestError";
import { syncEventGameRooms } from "../logic/EventGameRooms";
import { moveGameVoice } from "../logic/EventGameVoice";
import {
  parseAnnouncementTime,
  parseAnnouncementClasses,
} from "../util/AnnouncementOptions";
import {
  gameType,
  invitedGameTeams,
  matchFormat,
  resolveGameTeam,
} from "../logic/EventGameRules";
import {
  publishEventGame,
  recoverEventGameDelivery,
  resolveUncertainDelivery,
  refreshEventGameMessages,
} from "../logic/EventGameDiscord";
import {
  liveAvailability,
  closeAvailability,
  cancelAvailability,
} from "../logic/EventGameAvailability";
import {
  availabilityReport,
  registeredGameReport,
  gameCsv,
  gameHeadline,
  gameHistorySummary,
  gameSummary,
  gameView,
  statsText,
} from "../logic/EventGameReports";
import { eventTeamService } from "../logic/EventTeamService";
import { eventGameAnnouncementSummary } from "../logic/EventGameAnnouncementSummary";
import { summaryEmbeds } from "../util/DiscordPresentation";
import {
  addRosterPlayers,
  assignRosterSide,
  liveRoster,
  resolveRosterGame,
  swapRosterPlayer,
} from "../logic/EventGameRoster";
import { rosterLocked } from "../logic/EventGameRosterState";
import { gameRooms } from "../logic/EventGameRoomState";
import { lockedRosterReport } from "../logic/EventGameRosterReport";
import { sideFields, sideSelectionInput } from "./EventGameSideOptions";
import { swapPlayerInput } from "./EventGameRosterOptions";
import { eventGameLockEmbeds } from "../logic/EventGameLockPresentation";

function gameOption(
  s: SlashCommandSubcommandBuilder,
  required = true,
  autocomplete = true
) {
  return s.addIntegerOption((o) =>
    o
      .setName("game")
      .setDescription(
        required
          ? "Event game number"
          : "Game number (defaults to latest scheduled game)"
      )
      .setMinValue(1)
      .setAutocomplete(autocomplete)
      .setRequired(required)
  );
}
function typeOption(
  s: SlashCommandSubcommandBuilder,
  required: boolean,
  combined = false
) {
  return s.addStringOption((o) => {
    o.setName("type")
      .setDescription(
        combined ? "Practice, official or both" : "Practice or official game"
      )
      .setRequired(required)
      .addChoices(
        { name: "Practice", value: "PRACTICE" },
        { name: "Official", value: "OFFICIAL" }
      );
    if (combined) o.addChoices({ name: "Both", value: "BOTH" });
    return o;
  });
}
function revisionOption(s: SlashCommandSubcommandBuilder, required: boolean) {
  return s.addIntegerOption((o) =>
    o
      .setName("revision")
      .setDescription("Current revision from /event-game view")
      .setMinValue(0)
      .setRequired(required)
  );
}
function reasonOption(s: SlashCommandSubcommandBuilder, required: boolean) {
  return s.addStringOption((o) =>
    o
      .setName("reason")
      .setDescription("Audit reason for correction or cancellation")
      .setMaxLength(500)
      .setRequired(required)
  );
}
function filters(s: SlashCommandSubcommandBuilder) {
  return typeOption(s, false, true)
    .addStringOption((o) =>
      o
        .setName("team")
        .setDescription("Team name or exact historical team ID")
        .setAutocomplete(true)
        .setMaxLength(100)
    )
    .addStringOption((o) =>
      o
        .setName("map")
        .setDescription("Map name (exact, case insensitive)")
        .setAutocomplete(true)
        .setMaxLength(100)
    )
    .addStringOption((o) =>
      o
        .setName("format")
        .setDescription("Side composition e.g. 1v1, 2v2, 1v1v1v1")
        .setMaxLength(30)
    )
    .addStringOption((o) =>
      o
        .setName("status")
        .setDescription("Match status")
        .addChoices(
          ...[
            "SCHEDULED",
            "IN_PROGRESS",
            "COMPLETED",
            "CANCELLED",
            "ABANDONED",
          ].map((value) => ({ name: value, value }))
        )
    );
}
export function registerEventGameCommands(data: SlashCommandBuilder) {
  const sub = (
    name: string,
    description: string,
    options: (s: SlashCommandSubcommandBuilder) => SlashCommandSubcommandBuilder
  ) => {
    data.addSubcommand((s) =>
      options(s.setName(name).setDescription(description)).addStringOption(
        (o) =>
          o
            .setName("event")
            .setDescription("Event ID (defaults to current)")
            .setAutocomplete(true)
      )
    );
  };
  sub("announce", "Schedule and announce a practice or official match", (s) =>
    typeOption(s, true)
      .addStringOption((o) =>
        o
          .setName("time")
          .setDescription("Time, e.g. 9 pm, tomorrow 7pm, or 9pm GMT")
          .setRequired(true)
      )
      .addStringOption((o) =>
        o
          .setName("map")
          .setDescription("Map name (select or type)")
          .setAutocomplete(true)
          .setMaxLength(100)
          .setRequired(true)
      )
      .addStringOption((o) =>
        o
          .setName("title")
          .setDescription("Optional title, e.g. Quarter final")
          .setMaxLength(150)
      )
      .addStringOption((o) =>
        o
          .setName("sides")
          .setDescription(
            "Optional: + allies, | opponents; omit to invite all teams"
          )
          .setMaxLength(1800)
      )
      .addStringOption((o) =>
        o
          .setName("settings")
          .setDescription("Game rules, damage, modifiers and other settings")
          .setMaxLength(1200)
      )
      .addStringOption((o) =>
        o
          .setName("banned_classes")
          .setDescription("Comma-separated banned classes, or none")
          .setAutocomplete(true)
          .setMaxLength(400)
      )
      .addStringOption((o) =>
        o
          .setName("phase_5_type")
          .setDescription("Phase 5 damage rule")
          .addChoices(
            { name: "Bleed", value: "Bleed" },
            { name: "Double damage", value: "Double" },
            { name: "Nothing", value: "Nothing" }
          )
      )
      .addIntegerOption((o) =>
        o
          .setName("players_needed")
          .setDescription("Minimum available players per team")
          .setMinValue(1)
          .setMaxValue(1000)
      )
      .addIntegerOption((o) =>
        o
          .setName("side_players_needed")
          .setDescription("Minimum available players per side")
          .setMinValue(1)
          .setMaxValue(1000)
      )
  );
  sub("sides", "Select playing sides after checking availability", (s) => {
    gameOption(s, false);
    for (const field of sideFields)
      s.addStringOption((o) =>
        o
          .setName(field)
          .setDescription(
            field.endsWith("_ally")
              ? "Select an allied team (optional)"
              : "Select a team; commas for extra allies"
          )
          .setAutocomplete(true)
          .setMaxLength(400)
      );
    return s.addStringOption((o) =>
      o
        .setName("sides")
        .setDescription("Advanced syntax: + allies, | opponents")
        .setMaxLength(1800)
    );
  });
  sub(
    "rooms",
    "Retry temporary side rooms or clear them before changing sides",
    (s) =>
      gameOption(s).addBooleanOption((o) =>
        o
          .setName("clear")
          .setDescription("Delete temporary rooms and their text history")
      )
  );
  sub(
    "publish",
    "Retry pending announcements or checkmark seeding without resending delivered messages",
    gameOption
  );
  sub(
    "recover",
    "Refresh saved announcements or recover an uncertain delivery",
    (s) =>
      gameOption(s)
        .addStringOption((o) =>
          o.setName("team").setDescription("Team for an uncertain delivery").setAutocomplete(true)
        )
        .addStringOption((o) =>
          o
            .setName("message")
            .setDescription("Exact message ID for an uncertain delivery")
        )
  );
  sub(
    "resolve-delivery",
    "Resolve an uncertain POST after inspecting Discord for the exact announcement",
    (s) =>
      reasonOption(
        gameOption(s)
          .addStringOption((o) =>
            o
              .setName("team")
              .setDescription("Team name or ID")
              .setAutocomplete(true)
              .setRequired(true)
          )
          .addStringOption((o) =>
            o
              .setName("attempt")
              .setDescription("Exact uncertain attempt token from view")
              .setRequired(true)
          )
          .addStringOption((o) =>
            o
              .setName("decision")
              .setDescription(
                "Retry only after verifying no message, or skip the delivery"
              )
              .setRequired(true)
              .addChoices(
                { name: "Retry after investigation", value: "retry" },
                { name: "Skip", value: "skip" }
              )
          ),
        true
      )
  );
  sub("registered", "Show registered players for the current event game", (s) =>
    s.addIntegerOption((o) =>
      o
        .setName("game")
        .setDescription("Game number (defaults to latest active game)")
        .setMinValue(1)
        .setAutocomplete(true)
    )
  );
  sub("lock", "Lock rosters and open substitutes", (s) =>
    gameOption(s, false).addBooleanOption((o) =>
      o
        .setName("accept_unknown")
        .setDescription("Explicitly accept unverified registrations")
    )
  );
  sub("swap", "Replace a locked player with an available teammate", (s) =>
    gameOption(
      s
        .addStringOption((o) =>
          o
            .setName("out")
            .setDescription("Select a locked starter (or enter IGN/ID)")
            .setAutocomplete(true)
            .setRequired(true)
        )
        .addStringOption((o) =>
          o
            .setName("in")
            .setDescription("Select an available teammate (or enter IGN/ID)")
            .setAutocomplete(true)
            .setRequired(true)
        ),
      false
    )
  );
  sub("add", "Add late players to the locked roster without replacing anyone", (s) =>
    gameOption(
      s.addStringOption((o) =>
        o.setName("player").setDescription("Select a late player")
          .setAutocomplete(true).setRequired(true)
      ).addStringOption((o) =>
        o.setName("player2").setDescription("Select another late player")
          .setAutocomplete(true)
      ),
      false
    )
  );
  sub("pick", "Pick a locked guest from another team for a side, or return them to the pool", (s) =>
    gameOption(
      s.addStringOption((o) =>
        o.setName("player").setDescription("Select a guest from an unselected team")
          .setAutocomplete(true).setRequired(true)
      ).addStringOption((o) =>
        o.setName("side").setDescription("Select a side or the unassigned pool")
          .setAutocomplete(true).setRequired(true)
      ),
      false
    )
  );
  sub("close", "Freeze availability; retries only unverified teams", (s) =>
    gameOption(s).addBooleanOption((o) =>
      o
        .setName("accept_unknown")
        .setDescription(
          "Explicitly finalise even if some Discord reactions cannot be verified"
        )
    )
  );
  sub(
    "cancel-availability",
    "Cancel availability for a cancelled, abandoned or voided game",
    (s) => reasonOption(gameOption(s), true)
  );
  sub(
    "start",
    "Record the actual start without affecting normal games or voice channels",
    (s) =>
      gameOption(s).addStringOption((o) =>
        o
          .setName("actual_start")
          .setDescription("Actual ISO start time (defaults to now)")
      )
  );
  sub("move", "Move the locked roster to side VCs or return players to team picking", (s) =>
    gameOption(s.addStringOption((o) =>
      o.setName("direction").setDescription("Where to move players").setRequired(true)
        .addChoices({ name: "To playing sides", value: "sides" }, { name: "Back to team picking", value: "back" })
    ))
  );
  sub("result", "Record or explicitly correct the match result", (s) =>
    gameOption(s)
      .addStringOption((o) =>
        o
          .setName("outcome")
          .setDescription("Default WIN; choose another outcome if appropriate")
          .addChoices(
            ...["WIN", "DRAW", "FORFEIT", "VOID", "ABANDONED", "CANCELLED"].map(
              (value) => ({ name: value, value })
            )
          )
      )
      .addStringOption((o) =>
        o
          .setName("winner")
          .setDescription("Select the winning side")
          .setAutocomplete(true)
      )
      .addStringOption((o) =>
        o
          .setName("placements")
          .setDescription(
            "Placements: green|red|yellow+blue; explicit gaps: 1=green|3=yellow"
          )
      )
      .addStringOption((o) =>
        o.setName("forfeits").setDescription("Forfeiting sides separated by |")
      )
      .addStringOption((o) =>
        o
          .setName("notes")
          .setDescription("Optional match notes")
          .setMaxLength(1000)
      )
      .addStringOption((o) =>
        o
          .setName("actual_start")
          .setDescription("Known actual ISO start time, or unknown to clear")
      )
      .addStringOption((o) =>
        o
          .setName("actual_end")
          .setDescription("Known actual ISO end time, or unknown to clear")
      )
      .addIntegerOption((o) =>
        o
          .setName("revision")
          .setDescription("Current revision required for result corrections")
          .setMinValue(0)
      )
      .addStringOption((o) =>
        o
          .setName("reason")
          .setDescription("Required reason for correcting an existing result")
          .setMaxLength(500)
      )
  );
  sub(
    "classify",
    "Correct a game's practice/official classification with audit history",
    (s) =>
      reasonOption(revisionOption(typeOption(gameOption(s), true), true), true)
  );
  sub(
    "participants",
    "Record or correct actual participants for a playing team",
    (s) =>
      reasonOption(
        revisionOption(
          gameOption(s)
            .addStringOption((o) =>
              o
                .setName("team")
                .setDescription("Playing team or original guest team")
                .setAutocomplete(true)
                .setRequired(true)
            )
            .addStringOption((o) =>
              o
                .setName("players")
                .setDescription(
                  "Space/comma separated IGNs, Discord or signup IDs; none for empty team"
                )
                .setMaxLength(2000)
                .setAutocomplete(true)
                .setRequired(true)
            ),
          true
        ).addBooleanOption((o) =>
          o
            .setName("substitutions")
            .setDescription(
              "Allow confirmed eligible non-roster players without changing team assignments"
            )
        ),
        false
      )
  );
  sub(
    "view",
    "View match settings, delivery, result, availability and actual participation",
    gameOption
  );
  sub("history", "Browse event match history with filters", (s) =>
    filters(s).addIntegerOption((o) =>
      o
        .setName("before")
        .setDescription("Show game numbers below this cursor")
        .setMinValue(1)
    )
  );
  sub(
    "export",
    "Export separate CSV datasets for matches, teams, availability and participants",
    filters
  );
  sub(
    "stats",
    "Event-only team and actual participant stats (official by default)",
    filters
  );
}
function parseDate(value: string | null): Date | undefined {
  if (value === null) return undefined;
  if (
    !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new EventRequestError(
      "Use an ISO date/time with timezone, e.g. 2026-12-12T19:00:00Z."
    );
  return new Date(value);
}
function actualDate(value: string | null): Date | null | undefined {
  return value?.trim().toLowerCase() === "unknown" ? null : parseDate(value);
}
async function filteredGames(
  i: ChatInputCommandInteraction,
  event: StandaloneEvent,
  action: string
) {
  const o = i.options,
    where: Prisma.EventGameWhereInput = {};
  const type =
    o.getString("type") ?? (action === "stats" ? "OFFICIAL" : "BOTH");
  if (type !== "BOTH") where.type = gameType(type);
  const status = o.getString("status");
  if (status) where.status = status as EventGameStatus;
  const team = o.getString("team"),
    map = o.getString("map"),
    format = o.getString("format");
  if (map) where.map = { equals: map, mode: "insensitive" };
  // Resolve historical names across all matches, not only the selected classification.
  if (team) {
    const all = await eventGameService.list(event.guildId, event.id);
    const snapshots = all.flatMap((g) => g.sides.flatMap((s) => s.teams));
    const current = await eventTeamService.list(event.guildId, event.id);
    const exact = [
      ...new Set([
        ...snapshots.filter((t) => t.teamId === team).map((t) => t.teamId),
        ...current.filter((t) => t.id === team).map((t) => t.id),
      ]),
    ];
    const names = [
      ...new Set([
        ...snapshots
          .filter((t) => t.name.toLowerCase() === team.trim().toLowerCase())
          .map((t) => t.teamId),
        ...current
          .filter((t) => t.name.toLowerCase() === team.trim().toLowerCase())
          .map((t) => t.id),
      ]),
    ];
    const ids = exact.length ? exact : names;
    if (ids.length !== 1)
      throw new EventRequestError(
        "Unknown or ambiguous historical team; use its exact ID."
      );
    where.teamIds = { has: ids[0] };
  }
  if (action === "history") {
    const before = o.getInteger("before");
    if (before) where.number = { lt: before };
  }
  const games = await eventGameService.list(event.guildId, event.id, where);
  return format
    ? games.filter((g) => matchFormat(g.sides) === format.trim())
    : games;
}
export async function executeEventGame(
  i: ChatInputCommandInteraction,
  event: StandaloneEvent
): Promise<string | null> {
  const o = i.options,
    action = o.getSubcommand(),
    guild = i.guild;
  const guildId = event.guildId,
    id = event.id,
    actor = i.user.id;
  if (!guild)
    throw new EventRequestError("Use event games in the event server.");
  const announcementReply = async (game: EventGame, error?: string) => {
    await i.editReply({
      embeds: [eventGameAnnouncementSummary(game, error)],
      allowedMentions: { parse: [] },
    });
    return null;
  };
  if (action === "announce") {
    const scheduledAt = parseAnnouncementTime(o.getString("time", true));
    if (!scheduledAt)
      throw new EventRequestError(
        "Could not understand the game time. Try 9 pm, tomorrow 7pm, or 9pm GMT."
      );
    const bansInput = o.getString("banned_classes");
    const bans =
      bansInput == null ? undefined : parseAnnouncementClasses(bansInput);
    if (bans === null)
      throw new EventRequestError(
        "Unrecognised banned class. Select classes from autocomplete, separate them with commas, or use none."
      );
    const phase5 = o.getString("phase_5_type");
    if (phase5 != null && !["Bleed", "Double", "Nothing"].includes(phase5))
      throw new EventRequestError("Select a valid Phase 5 damage rule.");
    const settings = [
      ...(bans ? ["Banned classes: " + (bans.join(", ") || "None")] : []),
      ...(phase5
        ? ["Phase 5: " + (phase5 === "Double" ? "Double damage" : phase5)]
        : []),
      o.getString("settings") ?? "",
    ]
      .filter(Boolean)
      .join("\n");
    const g = await eventGameService.schedule(guildId, id, actor, {
      requestId: i.id,
      title: o.getString("title") ?? "",
      type: o.getString("type", true),
      sides: o.getString("sides") ?? "",
      scheduledAt,
      map: o.getString("map", true),
      settings,
      playersNeeded: o.getInteger("players_needed"),
      sidePlayersNeeded: o.getInteger("side_players_needed"),
    });
    let published: EventGame;
    try {
      published = await publishEventGame(guild, g);
    } catch (error) {
      if (error instanceof EventRequestError)
        return announcementReply(g, error.message);
      throw error;
    }
    return announcementReply(published);
  }
  if (["history", "stats", "export"].includes(action)) {
    const games = await filteredGames(i, event, action);
    if (action === "stats") return statsText(games);
    if (action === "export") {
      const files = Object.entries(gameCsv(games)).map(
        ([name, csv]) =>
          new AttachmentBuilder(Buffer.from(csv, "utf8"), { name })
      );
      await i.editReply({
        content:
          "Event match export: " +
          games.length +
          " unique match records. Availability export uses saved snapshots only.",
        files,
        allowedMentions: { parse: [] },
      });
      return null;
    }
    const page = games.slice(0, 10);
    return page.length
      ? page.map(gameHistorySummary).join("\n\n") +
          (games.length > 10
            ? "\nNext page: before:" + page[page.length - 1].number
            : "")
      : "No matching event games.";
  }
  if (action === "registered" || action === "availability") {
    const requested = o.getInteger("game");
    const game =
      requested == null
        ? await eventGameService.current(guildId, id)
        : await eventGameService.get(guildId, id, requested);
    if (rosterLocked(game))
      return lockedRosterReport(
        game,
        game.status === "SCHEDULED" ? await liveRoster(guild, game) : undefined
      );
    return registeredGameReport(game, await liveAvailability(guild, game));
  }
  const g =
    ["lock", "swap", "add", "pick", "sides"].includes(action)
      ? await resolveRosterGame(guildId, id, o.getInteger("game"))
      : await eventGameService.get(guildId, id, o.getInteger("game", true));
  const number = g.number;
  const teamId = (name: string) =>
    resolveGameTeam(
      name,
      invitedGameTeams(g).map((t) => ({ id: t.teamId, name: t.name }))
    ).id;
  const refresh = async (updated: typeof g, text?: string) => {
    const failures = await refreshEventGameMessages(guild, updated);
    return (
      (text ?? gameSummary(updated)) +
      (failures.length
        ? "\n\n**Game saved, but not all announcements were updated.**\n" +
          failures.length +
          " announcement(s) could not be refreshed."
        : "")
    );
  };
  const roomUpdate = async (updated: EventGame, clear = false) => {
    try {
      return await syncEventGameRooms(guild, updated, actor, clear);
    } catch (error) {
      return {
        incomplete: true,
        message:
          "**Game saved, but room setup or cleanup needs attention.**\n" +
          (error instanceof EventRequestError
            ? error.message
            : "Check the bot’s channel permissions and retry /event-game rooms."),
      };
    }
  };
  const updateRooms = async (
    updated: EventGame,
    clear = false,
    details?: string
  ) => {
    const { message } = await roomUpdate(updated, clear);
    const current = await eventGameService.get(guildId, id, number);
    return refresh(
      current,
      (details ?? gameSummary(current)) + "\n\n" + message
    );
  };
  switch (action) {
    case "rooms":
      return updateRooms(g, o.getBoolean("clear") ?? false);
    case "sides": {
      const selected = await eventGameService.setSides(
        guildId,
        id,
        number,
        actor,
        sideSelectionInput(o, g.id)
      );
      return refresh(selected, gameSummary(selected) +
        "\n\nUse /event-game pick for guest players, then /event-game move to create rooms and move the roster.");
    }
    case "publish":
      return announcementReply(await publishEventGame(guild, g));
    case "recover": {
      const team = o.getString("team");
      const message = o.getString("message");
      if (!!team !== !!message)
        throw new EventRequestError(
          "Supply both team and message to recover an uncertain delivery, or omit both to refresh saved announcements."
        );
      const selected = team && message ? teamId(team) : undefined;
      const current =
        selected && message
          ? await recoverEventGameDelivery(guild, g, selected, message, actor)
          : g;
      const known = current.deliveries.filter(
        (d) =>
          (!selected || d.teamId === selected) &&
          ["READY", "SENT"].includes(d.status)
      );
      const failures = await refreshEventGameMessages(guild, current, selected);
      const pending = current.deliveries.filter(
        (d) => d.status === "PENDING" || d.status === "SENT"
      ).length;
      const uncertain = current.deliveries.filter(
        (d) => d.status === "SENDING"
      ).length;
      return [
        gameHeadline(current),
        `Refreshed ${known.length - failures.length} of ${known.length} saved announcements. Existing reactions were preserved; no new announcements were sent.`,
        failures.length
          ? `${failures.length} announcement(s) could not be refreshed. Check the original messages and channel permissions. Deleted messages and their reactions cannot be restored.`
          : "",
        pending &&
        current.availabilityStatus === "OPEN" &&
        ["SCHEDULED", "IN_PROGRESS"].includes(current.status)
          ? `Use /event-game publish game:${number} to retry unsent announcements or missing registration reactions.`
          : "",
        uncertain
          ? `${uncertain} delivery attempt(s) still need verification. Use /event-game view game:${number}, then recover with the exact team and message ID.`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    case "resolve-delivery":
      return gameSummary(
        await resolveUncertainDelivery(
          guild,
          g,
          teamId(o.getString("team", true)),
          o.getString("attempt", true),
          o.getString("decision", true) as "retry" | "skip",
          actor,
          o.getString("reason", true)
        )
      );
    case "pick": {
      const selected = await assignRosterSide(
        guild, g, actor, swapPlayerInput(g, o.getString("player", true)), o.getString("side", true)
      );
      return refresh(selected, gameSummary(selected) +
        "\n\nGuest pick saved. Use /event-game registered to review the roster.");
    }
    case "add": {
      const inputs = [o.getString("player", true), o.getString("player2")]
        .filter((value): value is string => value !== null)
        .map((value) => swapPlayerInput(g, value));
      const added = await addRosterPlayers(guild, g, actor, inputs);
      const saved = `Game #${number}: ${inputs.length} player(s) added to the locked roster.`;
      return gameRooms(added).length
        ? updateRooms(added, false, saved)
        : refresh(added, saved);
    }
    case "swap": {
      const swapped = await swapRosterPlayer(
        guild,
        g,
        actor,
        swapPlayerInput(g, o.getString("out", true)),
        swapPlayerInput(g, o.getString("in", true))
      );
      const saved = `Game #${number}: roster substitution saved.`;
      return gameRooms(swapped).length
        ? updateRooms(swapped, false, saved)
        : saved;
    }
    case "lock":
    case "close": {
      const closed = await closeAvailability(
        guild,
        g,
        actor,
        o.getBoolean("accept_unknown") ?? false,
        action === "lock"
      );
      const rooms =
        action === "lock" && rosterLocked(closed) && gameRooms(closed).length > 0
          ? await roomUpdate(closed)
          : undefined;
      const current = rooms
        ? await eventGameService.get(guildId, id, number)
        : closed;
      const failures = await refreshEventGameMessages(guild, current);
      const pages = eventGameLockEmbeds(
        current,
        action,
        failures.length,
        rooms
      );
      await i.editReply({ embeds: [pages[0]], allowedMentions: { parse: [] } });
      for (const embed of pages.slice(1))
        await i.followUp({ embeds: [embed], allowedMentions: { parse: [] } });
      return null;
    }
    case "cancel-availability":
      return refresh(
        await cancelAvailability(guildId, g, actor, o.getString("reason", true))
      );
    case "move": {
      const direction = o.getString("direction", true);
      if (direction !== "sides" && direction !== "back")
        throw new EventRequestError("Select a valid voice direction.");
      const report = await moveGameVoice(guild, g, actor, direction);
      return refresh(await eventGameService.get(guildId, id, number), report);
    }
    case "start":
      return refresh(
        await eventGameService.start(
          guildId,
          id,
          number,
          actor,
          parseDate(o.getString("actual_start"))
        )
      );
    case "result":
      return updateRooms(
        await eventGameService.result(guildId, id, number, actor, {
          outcome: (o.getString("outcome") ?? "WIN") as EventGameOutcome,
          winner: o.getString("winner"),
          placements: o.getString("placements"),
          forfeits: o.getString("forfeits"),
          notes: o.getString("notes"),
          start: actualDate(o.getString("actual_start")),
          end: actualDate(o.getString("actual_end")),
          revision: o.getInteger("revision"),
          reason: o.getString("reason"),
        })
      );
    case "classify":
      return refresh(
        await eventGameService.classify(
          guildId,
          id,
          number,
          actor,
          gameType(o.getString("type", true)),
          o.getString("reason", true),
          o.getInteger("revision", true)
        )
      );
    case "participants":
      return gameSummary(
        await eventGameService.participants(
          guildId,
          id,
          number,
          actor,
          o.getString("team", true),
          o.getString("players", true),
          o.getBoolean("substitutions") ?? false,
          o.getInteger("revision", true),
          o.getString("reason")
        )
      );
    case "view": {
      const rows = await liveAvailability(guild, g);
      const pages = summaryEmbeds(
        "Event game details",
        gameSummary(g) + "\n\n" + availabilityReport(g, rows)
      );
      // Explicit organiser view retains revision, attempts, audit and all evidence.
      await i.editReply({
        embeds: [pages[0]],
        files: [
          new AttachmentBuilder(Buffer.from(gameView(g, rows)), {
            name: `game-${g.number}-diagnostics.txt`,
          }),
        ],
        allowedMentions: { parse: [] },
      });
      for (const embed of pages.slice(1))
        await i.followUp({ embeds: [embed], allowedMentions: { parse: [] } });
      return null;
    }
    default:
      throw new EventRequestError("Unknown event game command.");
  }
}
