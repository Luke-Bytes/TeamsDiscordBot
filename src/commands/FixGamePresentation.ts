import {
  AutocompleteInteraction,
  SlashCommandBuilder,
  SlashCommandSubcommandBuilder,
} from "discord.js";
import { AnniClass } from "@prisma/client";
import { GameInstance } from "../database/GameInstance";
import {
  describeRepair,
  GameRepair,
  repairFindings,
} from "../logic/GameRepair";
import { escapeText } from "../util/Utils";
import type TeamCommand from "./TeamCommand";

const methodChoices = [
  { name: "Captain draft", value: "DRAFT" },
  { name: "Snake draft", value: "SNAKE_DRAFT" },
  { name: "Random", value: "RANDOMISED" },
  { name: "Elo", value: "ELO" },
  { name: "Balanced", value: "BALANCE" },
] as const;

export const legacyRepairPaths: Record<string, string> = {
  "teams/clear-session": "clear-session",
  "teams/unfinalise": "unfinalise",
  "teams/resume": "repair-draft",
  "teams/finalise": "finalise",
  "draft/pick": "draft-pick",
  "draft/set-turn": "repair-draft",
  "state/start": "start",
  "state/restore-prestart": "restore-prestart",
  "mvp/reset": "reset-mvp",
  "mvp/add-vote": "add-mvp-vote",
  "bans/reset-captains": "reset-captain-bans",
  "bans/organiser": "organiser-ban",
  "settings/no-elo": "no-elo",
};

const reason = (s: SlashCommandSubcommandBuilder) =>
  s.addStringOption((o) =>
    o
      .setName("reason")
      .setDescription("Brief reason for the repair (audit log)")
      .setMinLength(3)
      .setMaxLength(200)
      .setRequired(true)
  );

const method = (s: SlashCommandSubcommandBuilder) =>
  reason(s).addStringOption((o) =>
    o
      .setName("method")
      .setDescription(
        "Actual team selection method; leave blank if already known"
      )
      .addChoices(...methodChoices)
  );

const player = (
  s: SlashCommandSubcommandBuilder,
  name: string,
  description: string
) =>
  s.addStringOption((o) =>
    o
      .setName(name)
      .setDescription(description)
      .setRequired(true)
      .setAutocomplete(true)
  );

export function buildFixGameCommand(name: string, description: string) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .addSubcommand((s) =>
      s
        .setName("inspect")
        .setDescription(
          "See game status, repair suggestions and detailed export"
        )
    )
    .addSubcommand((s) =>
      method(
        s
          .setName("finalise")
          .setDescription(
            "Mark existing teams finalised or commit a completed draft"
          )
      )
    )
    .addSubcommand((s) =>
      reason(
        s
          .setName("unfinalise")
          .setDescription("Undo team finalisation without changing assignments")
      )
    )
    .addSubcommand((s) =>
      reason(
        s
          .setName("clear-session")
          .setDescription(
            "Clear a stuck team selection session without losing draft picks"
          )
      )
    )
    .addSubcommand((s) =>
      reason(
        s
          .setName("repair-draft")
          .setDescription(
            "Fix a stalled draft timer or restore its provable turn automatically"
          )
      )
    )
    .addSubcommand((s) =>
      reason(
        player(
          s
            .setName("draft-pick")
            .setDescription("Pick on behalf of the current captain"),
          "player",
          "Eligible player in the current draft pool"
        )
      )
    )
    .addSubcommand((s) =>
      method(
        s
          .setName("start")
          .setDescription(
            "Mark an already-started match started without moving players"
          )
      )
    )
    .addSubcommand((s) =>
      reason(
        s
          .setName("restore-prestart")
          .setDescription(
            "Return to pre-start if the match has not actually started"
          )
      )
    )
    .addSubcommand((s) =>
      reason(
        player(
          player(
            s
              .setName("add-mvp-vote")
              .setDescription("Record a verified missing MVP vote"),
            "voter",
            "Registered player who has not voted"
          ),
          "target",
          "Eligible teammate"
        )
      )
    )
    .addSubcommand((s) =>
      reason(
        s
          .setName("reset-mvp")
          .setDescription(
            "Clear both teams' MVP votes so players can vote again"
          )
      )
    )
    .addSubcommand((s) =>
      reason(
        s
          .setName("reset-captain-bans")
          .setDescription(
            "Reset captain bans and locks before bans are announced"
          )
      )
    )
    .addSubcommand((s) =>
      reason(
        s
          .setName("organiser-ban")
          .setDescription("Add or remove an organiser-owned class ban")
          .addStringOption((o) =>
            o
              .setName("action")
              .setDescription("Add or remove a ban")
              .setRequired(true)
              .addChoices(
                { name: "Add ban", value: "add" },
                { name: "Remove ban", value: "remove" }
              )
          )
          .addStringOption((o) =>
            o
              .setName("class")
              .setDescription("Select a class")
              .setRequired(true)
              .setAutocomplete(true)
          )
      )
    )
    .addSubcommand((s) =>
      reason(
        s
          .setName("no-elo")
          .setDescription(
            "Make the current match unrated and disable Double Elo"
          )
      )
    );
}

function canPreview(
  game: GameInstance,
  command: TeamCommand,
  repair: GameRepair
): boolean {
  try {
    describeRepair(game, command, repair);
    return true;
  } catch {
    return false;
  }
}

/** Resume the recorded turn if valid; otherwise restore only a uniquely provable turn. */
export function resolveDraftRepair(
  game: GameInstance,
  command: TeamCommand
): GameRepair {
  const resume: GameRepair = { kind: "resume" };
  try {
    describeRepair(game, command, resume);
    return resume;
  } catch (error) {
    const candidates = (["RED", "BLUE"] as const)
      .map((team): GameRepair => ({ kind: "set-turn", team }))
      .filter((repair) => canPreview(game, command, repair));
    if (candidates.length === 1) return candidates[0];
    throw error;
  }
}

type Choice = { name: string; value: string };

export function fixGameSuggestions(
  interaction: AutocompleteInteraction,
  game: GameInstance,
  command: TeamCommand
): Choice[] {
  const { name, value } = interaction.options.getFocused(true);
  const sub = interaction.options.getSubcommand();
  const query = value.trim().toLowerCase();
  let choices: Choice[] = [];
  if (sub === "organiser-ban" && name === "class") {
    const action = interaction.options.getString("action");
    const actions =
      action === "add" || action === "remove"
        ? ([action] as const)
        : (["add", "remove"] as const);
    choices = Object.values(AnniClass)
      .filter((value) =>
        actions.some((action) =>
          canPreview(game, command, { kind: "organiser-ban", action, value })
        )
      )
      .map((value) => ({
        name: value[0] + value.slice(1).toLowerCase(),
        value,
      }));
  } else if (sub === "draft-pick" || sub === "add-mvp-vote") {
    const voter = interaction.options.getString("voter");
    for (const team of ["RED", "BLUE", "UNDECIDED"] as const) {
      for (const p of game.teams[team]) {
        const id = p.discordSnowflake;
        const eligible =
          sub === "draft-pick" && name === "player"
            ? canPreview(game, command, { kind: "manual-pick", target: id })
            : sub === "add-mvp-vote" && name === "target" && voter
              ? canPreview(game, command, {
                  kind: "add-vote",
                  voter,
                  target: id,
                })
              : sub === "add-mvp-vote" &&
                  name === "voter" &&
                  team !== "UNDECIDED"
                ? game.teams[team].some((target) =>
                    canPreview(game, command, {
                      kind: "add-vote",
                      voter: id,
                      target: target.discordSnowflake,
                    })
                  )
                : false;
        if (eligible) choices.push({ name: p.ignUsed || id, value: id });
      }
    }
  }
  return choices
    .filter(
      (choice) =>
        choice.name.toLowerCase().includes(query) ||
        choice.value.includes(query)
    )
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 25);
}

export function formatFixGameStatus(
  game: GameInstance,
  command: TeamCommand
): string {
  const session = command.teamPickingSession;
  const findings = repairFindings(game, session);
  const lines = [
    "**Game repair — current state**",
    `**Game:** ${!game.announced ? "Not announced" : game.isFinished ? "Finished" : game.getGameStartStatus() === "idle" ? "Pre-start" : game.getGameStartStatus() === "starting" ? "Starting" : "Started"}`,
    `**Teams:** 🔴 ${game.teams.RED.length} · 🔵 ${game.teams.BLUE.length} · Unassigned ${game.teams.UNDECIDED.length}`,
    `**Selection:** ${methodChoices.find((choice) => choice.value === game.teamsDecidedBy)?.name ?? "Not finalised"} · Session: ${session?.state ?? "None"}`,
    `**Rating:** ${game.noElo || game.organiserNoElo || game.isRelaxedSeason ? "No Elo" : game.isDoubleElo ? "Double Elo" : "Rated"}`,
    "",
    "**Checks**",
    ...(findings.length
      ? findings.map((finding) => `• ${escapeText(finding)}`)
      : ["No supported inconsistencies detected."]),
    "",
    "**Available repairs (only if needed)**",
  ];
  const tips: string[] = [];
  const add = (path: string, description: string) =>
    tips.push(`• \`/fix-game ${path}\` — ${description}`);
  const methods = methodChoices.map((choice) => choice.value);
  if (canPreview(game, command, { kind: "finalise" }))
    add("finalise", "Commit the completed draft.");
  else if (
    methods.some((method) =>
      canPreview(game, command, { kind: "finalise", method })
    )
  )
    add("finalise", "Restore the selection marker; choose the actual method.");
  try {
    const repair = resolveDraftRepair(game, command);
    add("repair-draft", "Resume the timer or restore the correct draft turn.");
    if (repair.kind === "resume")
      add("draft-pick", "Record a captain's verified pick.");
  } catch {
    // No provably repairable draft turn.
  }
  if (canPreview(game, command, { kind: "clear-session" }))
    add("clear-session", "Clear a stale selection session.");
  if (canPreview(game, command, { kind: "unfinalise" }))
    add("unfinalise", "Undo finalisation; keep assignments.");
  if (
    canPreview(game, command, { kind: "start" }) ||
    methods.some((method) =>
      canPreview(game, command, { kind: "start", method })
    )
  )
    add("start", "Only if the Minecraft match has actually started.");
  if (canPreview(game, command, { kind: "restore-prestart" }))
    add("restore-prestart", "Only if the Minecraft match has not started.");
  if (
    game.isFinished &&
    (["RED", "BLUE"] as const).some((team) =>
      game.teams[team].some((voter) =>
        game.teams[team].some((target) =>
          canPreview(game, command, {
            kind: "add-vote",
            voter: voter.discordSnowflake,
            target: target.discordSnowflake,
          })
        )
      )
    )
  )
    add("add-mvp-vote", "Record a verified missing vote.");
  if (canPreview(game, command, { kind: "reset-mvp" }))
    add("reset-mvp", "Clear votes only if the ledger is unreliable.");
  if (canPreview(game, command, { kind: "reset-captain-bans" }))
    add("reset-captain-bans", "Reset captain bans before the deadline.");
  if (
    Object.values(AnniClass).some(
      (value) =>
        canPreview(game, command, {
          kind: "organiser-ban",
          action: "add",
          value,
        }) ||
        canPreview(game, command, {
          kind: "organiser-ban",
          action: "remove",
          value,
        })
    )
  )
    add("organiser-ban", "Correct an organiser-owned class ban.");
  if (canPreview(game, command, { kind: "no-elo" }))
    add("no-elo", "Make the match explicitly unrated.");
  lines.push(
    ...(tips.length
      ? tips
      : ["No common repair currently passes preview checks."])
  );
  lines.push(
    "",
    "Read-only. Verify the actual match before confirming any repair; persistence was not queried."
  );
  return lines.join("\n");
}
