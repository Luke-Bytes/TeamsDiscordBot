import {
  AttachmentBuilder,
  type ChatInputCommandInteraction,
  type SlashCommandBuilder,
  type SlashCommandSubcommandBuilder,
} from "discord.js";
import type {
  EventGameOutcome,
  EventGameStatus,
  Prisma,
  StandaloneEvent,
} from "@prisma/client";
import { eventGameService } from "../logic/EventGameService";
import { EventRequestError } from "../logic/EventRequestError";
import {
  gameType,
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
  gameCsv,
  gameHeadline,
  gameHistorySummary,
  gameView,
  statsText,
} from "../logic/EventGameReports";
import { eventTeamService } from "../logic/EventTeamService";

function gameOption(s: SlashCommandSubcommandBuilder) {
  return s.addIntegerOption((o) =>
    o
      .setName("game")
      .setDescription("Event game number")
      .setMinValue(1)
      .setRequired(true)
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
      .setDescription("Current revision from /event game view")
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
        .setMaxLength(100)
    )
    .addStringOption((o) =>
      o
        .setName("map")
        .setDescription("Map name (exact, case insensitive)")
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
  data.addSubcommandGroup((group) => {
    group
      .setName("game")
      .setDescription("Schedule and record standalone event matches");
    const sub = (
      name: string,
      description: string,
      options: (
        s: SlashCommandSubcommandBuilder
      ) => SlashCommandSubcommandBuilder
    ) => {
      group.addSubcommand((s) =>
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
            .setName("title")
            .setDescription("Game title")
            .setMaxLength(150)
            .setRequired(true)
        )
        .addStringOption((o) =>
          o
            .setName("sides")
            .setDescription(
              "Use + for allies and | for opponents, e.g. red=eggs+meramii|blue=wized"
            )
            .setMaxLength(1800)
            .setRequired(true)
        )
        .addStringOption((o) =>
          o
            .setName("time")
            .setDescription("Scheduled ISO date/time with timezone")
            .setRequired(true)
        )
        .addStringOption((o) =>
          o
            .setName("map")
            .setDescription("Map name")
            .setMaxLength(100)
            .setRequired(true)
        )
        .addStringOption((o) =>
          o
            .setName("settings")
            .setDescription("Game rules, damage, modifiers and other settings")
            .setMaxLength(1200)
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
    sub(
      "publish",
      "Retry pending announcements or checkmark seeding without resending delivered messages",
      gameOption
    );
    sub(
      "recover",
      "Recover an uncertain delivery using its exact bot message ID",
      (s) =>
        gameOption(s)
          .addStringOption((o) =>
            o
              .setName("team")
              .setDescription("Team name or ID")
              .setRequired(true)
          )
          .addStringOption((o) =>
            o
              .setName("message")
              .setDescription("Exact Discord message ID")
              .setRequired(true)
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
    sub(
      "availability",
      "Show current or frozen reaction availability per side and team",
      gameOption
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
    sub("result", "Record or explicitly correct the match result", (s) =>
      gameOption(s)
        .addStringOption((o) =>
          o
            .setName("outcome")
            .setDescription(
              "Default WIN; choose another outcome if appropriate"
            )
            .addChoices(
              ...[
                "WIN",
                "DRAW",
                "FORFEIT",
                "VOID",
                "ABANDONED",
                "CANCELLED",
              ].map((value) => ({ name: value, value }))
            )
        )
        .addStringOption((o) =>
          o
            .setName("winner")
            .setDescription("Winning side ID, label or explicit colour")
        )
        .addStringOption((o) =>
          o
            .setName("placements")
            .setDescription(
              "Placements: green|red|yellow+blue; explicit gaps: 1=green|3=yellow"
            )
        )
        .addStringOption((o) =>
          o
            .setName("forfeits")
            .setDescription("Forfeiting sides separated by |")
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
        reasonOption(
          revisionOption(typeOption(gameOption(s), true), true),
          true
        )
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
                  .setDescription("Playing team name or ID")
                  .setRequired(true)
              )
              .addStringOption((o) =>
                o
                  .setName("players")
                  .setDescription(
                    "Space/comma separated IGNs, Discord or signup IDs; none for empty team"
                  )
                  .setMaxLength(2000)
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
    return group;
  });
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
  if (action === "announce") {
    const g = await eventGameService.schedule(guildId, id, actor, {
      requestId: i.id,
      title: o.getString("title", true),
      type: o.getString("type", true),
      sides: o.getString("sides", true),
      scheduledAt: parseDate(o.getString("time", true))!,
      map: o.getString("map", true),
      settings: o.getString("settings") ?? "",
      playersNeeded: o.getInteger("players_needed"),
      sidePlayersNeeded: o.getInteger("side_players_needed"),
    });
    try {
      return gameView(await publishEventGame(guild, g));
    } catch (error) {
      if (error instanceof EventRequestError)
        return (
          gameHeadline(g) +
          " saved. " +
          error.message +
          " Use /event game publish game:" +
          g.number +
          " after repair."
        );
      throw error;
    }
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
  const number = o.getInteger("game", true);
  const g = await eventGameService.get(guildId, id, number);
  const teamId = (name: string) =>
    resolveGameTeam(
      name,
      g.sides.flatMap((s) =>
        s.teams.map((t) => ({ id: t.teamId, name: t.name }))
      )
    ).id;
  const refresh = async (updated: typeof g, text?: string) => {
    const failures = await refreshEventGameMessages(guild, updated);
    return (
      (text ?? gameView(updated)) +
      (failures.length
        ? "\nSaved in the database; " +
          failures.length +
          " announcement(s) could not be refreshed."
        : "")
    );
  };
  switch (action) {
    case "publish":
      return gameView(await publishEventGame(guild, g));
    case "recover":
      return gameView(
        await recoverEventGameDelivery(
          guild,
          g,
          teamId(o.getString("team", true)),
          o.getString("message", true),
          actor
        )
      );
    case "resolve-delivery":
      return gameView(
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
    case "availability":
      return (
        gameHeadline(g) +
        "\n" +
        availabilityReport(g, await liveAvailability(guild, g))
      );
    case "close": {
      const closed = await closeAvailability(
        guild,
        g,
        actor,
        o.getBoolean("accept_unknown") ?? false
      );
      return refresh(
        closed,
        gameHeadline(closed) +
          "\n" +
          availabilityReport(closed, closed.availability) +
          (closed.availabilityStatus === "CLOSING"
            ? "\nRetry close or explicitly accept unknown results."
            : "")
      );
    }
    case "cancel-availability":
      return refresh(
        await cancelAvailability(guildId, g, actor, o.getString("reason", true))
      );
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
      return refresh(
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
      return gameView(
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
    case "view":
      return gameView(g, await liveAvailability(guild, g));
    default:
      throw new EventRequestError("Unknown event game command.");
  }
}
