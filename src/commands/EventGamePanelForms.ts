import {
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ModalSubmitInteraction,
} from "discord.js";
import { EventRequestError } from "../logic/EventRequestError";
import { parseAnnouncementTime } from "../util/AnnouncementOptions";
import type { ScheduleGame } from "../logic/EventGameService";
import type { GameForm, GameMutation } from "./EventGamePanelState";

function field(
  id: string,
  label: string,
  max: number,
  required = false,
  paragraph = false,
  value?: string
) {
  const input = new TextInputBuilder()
    .setCustomId(id)
    .setLabel(label)
    .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setMaxLength(max)
    .setRequired(required);
  if (value) input.setValue(value);
  return new ActionRowBuilder<TextInputBuilder>().addComponents(input);
}

export function announcementForm(customId: string, type: string) {
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(
      type === "OFFICIAL"
        ? "Official match announcement"
        : "Practice match announcement"
    )
    .addComponents(
      field("time", "When? (e.g. tomorrow 7pm GMT)", 100, true),
      field("map", "Map", 100, true),
      field("title", "Title (optional)", 150),
      field("settings", "Settings and rules (optional)", 1200, false, true),
      field("targets", "Players needed: team/side (optional)", 20)
    );
}

export function readAnnouncement(
  i: ModalSubmitInteraction,
  type: string
): ScheduleGame {
  const read = (id: string) => i.fields.getTextInputValue(id).trim();
  const scheduledAt = parseAnnouncementTime(read("time"));
  if (!scheduledAt)
    throw new EventRequestError(
      "Enter a valid game time, e.g. tomorrow 7pm GMT."
    );
  const targets = read("targets");
  const match = /^(\d*)\s*\/\s*(\d*)$/.exec(targets);
  if (targets && (!match || (!match[1] && !match[2])))
    throw new EventRequestError(
      "Use team/side readiness targets, e.g. 8/18 or /18."
    );
  return {
    requestId: i.id,
    title: read("title"),
    type,
    sides: "",
    scheduledAt,
    map: read("map"),
    settings: read("settings"),
    playersNeeded: match?.[1] ? Number(match[1]) : null,
    sidePlayersNeeded: match?.[2] ? Number(match[2]) : null,
  };
}

export function gameMutationForm(customId: string, data: GameForm) {
  const modal = new ModalBuilder().setCustomId(customId);
  if (data.form === "result") {
    return modal
      .setTitle("Match result details")
      .addComponents(
        field("placements", "Placements (optional, e.g. A|B+C)", 100),
        field("notes", "Result notes (optional)", 1000, false, true),
        field("start", "Actual start ISO (blank = keep)", 40),
        field("end", "Actual end ISO (blank = keep)", 40),
        field("reason", "Reason (required for correction)", 500)
      );
  }
  return modal
    .setTitle(
      data.form === "classification"
        ? "Correct classification"
        : data.form === "participant-correction"
          ? "Correct actual participants"
          : "Cancel availability"
    )
    .addComponents(field("reason", "Reason", 500, true, true));
}

function actualDate(value: string): Date | null | undefined {
  if (!value) return undefined;
  if (value.toLowerCase() === "unknown") return null;
  if (
    !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new EventRequestError(
      "Use an ISO date/time with timezone, or unknown to clear."
    );
  return new Date(value);
}

export function readGameMutation(
  i: ModalSubmitInteraction,
  data: GameForm
): GameMutation {
  const read = (id: string) => i.fields.getTextInputValue(id).trim();
  const reason = read("reason");
  switch (data.form) {
    case "result":
      return {
        action: "result",
        outcome: data.outcome,
        winner: data.winner,
        forfeits: data.forfeits,
        placements: read("placements") || undefined,
        notes: read("notes") || undefined,
        start: actualDate(read("start")),
        end: actualDate(read("end")),
        reason: reason || undefined,
      };
    case "participant-correction":
      return {
        action: "participants",
        team: data.team,
        players: data.players,
        reason,
      };
    case "classification":
      return { action: "classify", type: data.type, reason };
    case "cancel-availability":
      return { action: "cancel-availability", reason };
  }
}
