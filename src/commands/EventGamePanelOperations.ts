import type { EventGame } from "@prisma/client";
import type { Guild } from "discord.js";
import { eventGameService } from "../logic/EventGameService";
import {
  cancelAvailability,
  closeAvailability,
  liveAvailability,
} from "../logic/EventGameAvailability";
import {
  publishEventGame,
  refreshEventGameMessages,
} from "../logic/EventGameDiscord";
import { moveGameVoice } from "../logic/EventGameVoice";
import { gameRooms } from "../logic/EventGameRoomState";
import { effectiveRoster, rosterLocked } from "../logic/EventGameRosterState";
import {
  attendanceResources,
  teamAttendance,
} from "../logic/EventGameAttendance";
import { liveRoster } from "../logic/EventGameRoster";
import {
  availabilityReport,
  gameSummary,
  registeredGameReport,
} from "../logic/EventGameReports";
import { participantTeams } from "../logic/EventGameRosterState";
import { lockedRosterReport } from "../logic/EventGameRosterReport";
import { eventIdentityReconciliationNote } from "../logic/EventGameIdentityReconciliation";
import { presentationText } from "../util/DiscordPresentation";
import {
  editGameRoster,
  refreshGameReport,
  gameRoomReport,
  updateGameRooms,
} from "./EventGameOperations";
import type { GameMutation } from "./EventGamePanelState";

export async function applyGameMutation(
  guild: Guild,
  game: EventGame,
  actor: string,
  mutation: GameMutation
): Promise<string> {
  const id = game.eventId,
    number = game.number;
  switch (mutation.action) {
    case "add":
    case "swap":
    case "pick":
      return editGameRoster(guild, game, actor, mutation);
    case "sides":
      return refreshGameReport(
        guild,
        await eventGameService.setSides(
          guild.id,
          id,
          number,
          actor,
          mutation.sides,
          game.revision
        ),
        "Playing sides saved."
      );
    case "lock": {
      const closed = await closeAvailability(
        guild,
        game,
        actor,
        false,
        true,
        game.revision
      );
      const rooms =
        rosterLocked(closed) && gameRooms(closed).length
          ? await updateGameRooms(guild, closed, actor)
          : undefined;
      const current = rooms
        ? await eventGameService.get(guild.id, id, number)
        : closed;
      return refreshGameReport(
        guild,
        current,
        [
          rosterLocked(current)
            ? "Roster locked. Late reactions now volunteer as substitutes."
            : "Registration evidence is incomplete. Retry locking to verify the remaining teams.",
          rosterLocked(current) ? eventIdentityReconciliationNote(current) : "",
          rooms?.message,
        ]
          .filter(Boolean)
          .join("\n\n")
      );
    }
    case "start":
      return refreshGameReport(
        guild,
        await eventGameService.start(
          guild.id,
          id,
          number,
          actor,
          undefined,
          game.revision
        ),
        "Actual start recorded."
      );
    case "move":
    case "return": {
      const report = await moveGameVoice(
        guild,
        game,
        actor,
        mutation.action === "move" ? "sides" : "back"
      );
      return refreshGameReport(
        guild,
        await eventGameService.get(guild.id, id, number),
        report
      );
    }
    case "rooms":
    case "clear":
      return gameRoomReport(
        guild,
        game,
        actor,
        mutation.action === "clear",
        "Temporary side rooms"
      );
    case "publish": {
      const current = await publishEventGame(guild, game);
      return `${current.deliveries.filter((d) => d.status === "READY").length} of ${current.deliveries.length} announcements ready. Any uncertain delivery requires /event-game view and exact-message recovery.`;
    }
    case "recover": {
      const failed = await refreshEventGameMessages(guild, game);
      return failed.length
        ? `${failed.length} saved announcements could not be refreshed. No new announcements were sent.`
        : "Saved announcements refreshed. Existing reactions preserved.";
    }
    case "result": {
      const saved = await eventGameService.result(guild.id, id, number, actor, {
        ...mutation,
        revision: game.revision,
      });
      return gameRoomReport(
        guild,
        saved,
        actor,
        false,
        "Result saved. Actual participation remains separate."
      );
    }
    case "participants":
      await eventGameService.participants(
        guild.id,
        id,
        number,
        actor,
        mutation.team,
        mutation.players.join(" ") || "none",
        false,
        game.revision,
        mutation.reason
      );
      return `Actual participation saved for the selected team (${mutation.players.length} players).`;
    case "classify":
      return refreshGameReport(
        guild,
        await eventGameService.classify(
          guild.id,
          id,
          number,
          actor,
          mutation.type,
          mutation.reason,
          game.revision
        ),
        "Classification corrected."
      );
    case "cancel-availability":
      return refreshGameReport(
        guild,
        await cancelAvailability(
          guild.id,
          game,
          actor,
          mutation.reason,
          game.revision
        ),
        "Outstanding availability cancelled."
      );
  }
}

export async function gamePanelReport(
  guild: Guild,
  game: EventGame,
  report: string
) {
  if (report === "details") {
    const recorded = participantTeams(game).map((team) => {
      const players = game.participants.filter((p) => p.teamId === team.id);
      return (
        `**${presentationText(team.name)} — Actual participation**\n` +
        (game.recordedTeamIds.includes(team.id)
          ? players
              .map((p) => presentationText(p.minecraftUsername))
              .join(", ") || "None recorded (explicit empty list)."
          : "Not yet recorded.")
      );
    });
    return [
      gameSummary(game),
      availabilityReport(game, await liveAvailability(guild, game)),
      ...recorded,
    ].join("\n\n");
  }
  if (report === "roster") {
    if (rosterLocked(game))
      return lockedRosterReport(
        game,
        game.status === "SCHEDULED" ? await liveRoster(guild, game) : undefined
      );
    return registeredGameReport(game, await liveAvailability(guild, game));
  }
  const resources = await attendanceResources(guild);
  const rows = await liveRoster(guild, game);
  const sections: string[] = [];
  for (const side of game.sides) {
    const players = effectiveRoster(game).filter((p) => p.sideId === side.id);
    const teamIds = [
      ...new Set([
        ...side.teams.map((t) => t.teamId),
        ...players.map((p) => p.teamId),
      ]),
    ];
    for (const teamId of teamIds) {
      const label = side.colour ?? side.label;
      const team =
        game.invitedTeams.find((t) => t.teamId === teamId) ??
        side.teams.find((t) => t.teamId === teamId);
      const title = `**${label} — ${presentationText(team?.name ?? "Event team")}**`;
      try {
        const result = await teamAttendance(
          guild,
          game,
          teamId,
          resources,
          rows.find((r) => r.teamId === teamId),
          gameRooms(game).length ? side.id : undefined
        );
        sections.push(
          [
            title,
            ...(
              [
                ["Present", result.present],
                ["Absent", result.missing],
                ["Unknown", result.unknown],
                ["Cannot access", result.inaccessible],
                ["Ineligible", result.row.inconsistent],
              ] as const
            ).map(
              ([name, list]) =>
                `${name} (${list.length}): ${list.map((p) => presentationText(p.minecraftUsername)).join(", ") || "None"}`
            ),
          ].join("\n")
        );
      } catch {
        sections.push(title + "\nAttendance could not be verified.");
      }
    }
  }
  return sections.join("\n\n") || "No playing sides.";
}
