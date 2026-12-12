import { randomUUID } from "node:crypto";
import { redactAuditValue } from "../util/CommandAuditLog";
import {
  RANK_METRICS,
  RANK_SCOPES,
  RANK_TYPES,
  RANK_FILTERS,
} from "./StatisticalRankings";

const PUBLIC_STATS = new Set([
  "get_player_all_time_stats",
  "get_my_all_time_stats",
  "get_player_stats",
  "get_my_stats",
  "get_my_win_rate_rank",
  "get_statistical_ranking",
]);
const PUBLIC_FIELDS = [
  "wins",
  "losses",
  "gamesPlayed",
  "winRatePercent",
  "mvps",
  "captainGames",
  "captainWins",
  "captainWinRatePercent",
  "season",
  "rank",
  "population",
  "winStreak",
  "loseStreak",
  "bestSingleSeasonWinStreak",
  "bestSingleSeasonLosingStreak",
  "elo",
  "seasonsWithStats",
] as const;

export function safeNaviLogText(value: string, limit: number): string {
  if (
    /mongodb(?:\+srv)?:\/\/|-----BEGIN|\b(?:DATABASE_BACKUP_URL|API_KEY|PASSWORD|TOKEN)\s*[:=]/i.test(
      value
    )
  )
    return "[redacted]";
  return redactAuditValue(value)
    .replace(
      /(?:mongodb(?:\+srv)?:\/\/|-----BEGIN|\b(?:DATABASE_BACKUP_URL|API_KEY|PASSWORD|TOKEN)\s*[:=]|\b[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,8}\.[A-Za-z0-9_-]{25,})[^\r\n]*/gi,
      "[redacted]"
    )
    .replace(/https?:\/\/[^\s<>]+/gi, "[link omitted]")
    .replace(/<@!?\d+>|<@&\d+>|<#\d+>|\b\d{17,20}\b/g, "[mention]")
    .replace(
      // eslint-disable-next-line no-control-regex -- Strip control characters from log text.
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
      " "
    )
    .slice(0, limit);
}

type ToolTrace = {
  name: string;
  selection: "automatic" | "model";
  status: string;
  observationStatus?: string;
  source: string;
  supplied: boolean;
  queued?: boolean;
  deterministic?: boolean;
  arguments?: Record<string, string | number>;
  evidence?: Record<string, unknown>;
  partial?: boolean;
};

/** Request-local diagnostics only; never stores raw prompts or provider bodies. */
export class NaviTrace {
  readonly request_id = randomUUID();
  readonly revision = "navi-quality-3";
  private readonly started = Date.now();
  private readonly tools: ToolTrace[] = [];
  private metadataOnly: boolean;
  provider?: string;
  model?: string;
  outcome = "failed";
  stage = "admission";
  delivery = "not_attempted";
  question?: string;
  resolvedQuestion?: string;
  reply?: string;
  identity?: string;
  references?: string;
  retrieved: string[] = [];
  knowledgeSupplied = false;
  inferenceRounds = 0;
  readonly httpAttempts: { round: number; status?: number }[] = [];
  errorKind?: string;
  errorCode?: string;

  constructor(
    readonly scope: "guild" | "dm",
    readonly invocation: "slash" | "mention",
    question: string
  ) {
    this.metadataOnly =
      scope === "dm" ||
      /\b(?:private|secret|quiz|preferences?|password|token|diagnostics?|scenario|wildcards?|masked|curse[ds]?|personality|partners?|ballots?|election)\b/i.test(
        question
      );
    if (!this.metadataOnly) this.question = safeNaviLogText(question, 450);
  }

  protect() {
    this.metadataOnly = true;
  }

  beginTool(
    name: string,
    selection: ToolTrace["selection"],
    approved: boolean
  ): ToolTrace {
    const entry: ToolTrace = {
      name: approved ? name : "unapproved",
      selection,
      status: "attempted",
      supplied: false,
      source: !approved
        ? "none"
        : PUBLIC_STATS.has(name)
          ? "fw_stats"
          : /historical/.test(name)
            ? "historical_archive"
            : name === "search_tournament_matches"
              ? "tournament_archive"
              : name.startsWith("get_game_") ||
                  name === "get_current_game_state" ||
                  name === "get_organiser_status"
                ? "game_state"
                : name === "get_command_catalog" || name === "list_organisers"
                  ? "discord"
                  : "fw_records",
    };
    this.tools.push(entry);
    return entry;
  }

  validated(entry: ToolTrace, args: Record<string, unknown>) {
    if (this.metadataOnly || !PUBLIC_STATS.has(entry.name)) return;
    const safe: Record<string, string | number> = {};
    if (typeof args.ign === "string" && /^[a-z0-9_]{3,16}$/i.test(args.ign))
      safe.ign = safeNaviLogText(args.ign, 16);
    if (typeof args.season === "number") safe.season = args.season;
    if (
      entry.name === "get_statistical_ranking" &&
      typeof args.compareIgn === "string" &&
      /^[a-z0-9_]{3,16}$/i.test(args.compareIgn)
    )
      safe.compareIgn = safeNaviLogText(args.compareIgn, 16);
    if (entry.name === "get_statistical_ranking") {
      for (const [key, values] of Object.entries({
        metric: RANK_METRICS,
        scope: RANK_SCOPES,
        seasonType: RANK_TYPES,
        direction: ["ascending", "descending"],
      }))
        if (values.some((value) => value === args[key]))
          safe[key] = String(args[key]);
      for (const key of [...RANK_FILTERS, "limit"])
        if (typeof args[key] === "number") safe[key] = args[key];
      if (args.self === true) safe.self = "caller";
    }
    entry.arguments = safe;
  }

  observed(entry: ToolTrace, payload: unknown, observation: string) {
    const data = JSON.parse(observation) as Record<string, unknown>;
    const statuses = [
      "ok",
      "no_stats",
      "not_found",
      "player_not_found",
      "ambiguous_player",
      "season_not_found",
      "unavailable",
      "unsupported",
      "result_too_large",
      "no_games",
      "population_too_large",
      "archive_unavailable",
      "invalid_query",
      "unverified",
      "not_found_in_current_roster",
      "not_eligible",
      "incomplete_evidence",
    ];
    const statusOf = (value: unknown) =>
      typeof value === "string" && statuses.includes(value)
        ? value
        : "returned";
    entry.status = statusOf((payload as { status?: unknown } | null)?.status);
    entry.observationStatus = statusOf(data.status);
    entry.partial =
      data.complete === false ||
      data.truncated === true ||
      data.moreSeasonsExist === true ||
      entry.observationStatus === "result_too_large" ||
      entry.status === "population_too_large";
    if (
      !this.metadataOnly &&
      PUBLIC_STATS.has(entry.name) &&
      (entry.status === "ok" || entry.name === "get_statistical_ranking")
    ) {
      const evidence: Record<string, unknown> = {};
      for (const key of PUBLIC_FIELDS) {
        const v = data[key];
        if (v === null || (typeof v === "number" && Number.isFinite(v)))
          evidence[key] = v;
      }
      if (entry.name === "get_statistical_ranking") {
        for (const [key, values] of Object.entries({
          metric: RANK_METRICS,
          scope: RANK_SCOPES,
          requestedScope: RANK_SCOPES,
          seasonType: ["ALL", "RANKED", "RELAXED"],
          direction: ["ascending", "descending"],
        }))
          if (values.some((value) => value === data[key]))
            evidence[key] = data[key];
        evidence.complete = data.complete === true;
        if (Array.isArray(data.entries))
          evidence.entries = data.entries
            .slice(0, 10)
            .map((row: Record<string, unknown>) => {
              const item: Record<string, unknown> = {};
              if (
                typeof row.player === "string" &&
                /^[a-z0-9_]{3,16}$/i.test(row.player)
              )
                item.player = safeNaviLogText(row.player, 16);
              for (const key of [
                "rank",
                "tied",
                "value",
                "gamesPlayed",
                "captainGames",
                "numerator",
                "denominator",
              ])
                if (typeof row[key] === "number" && Number.isFinite(row[key]))
                  item[key] = row[key];
              return item;
            });
      }
      entry.evidence = evidence;
    }
  }

  inference() {
    this.inferenceRounds++;
    this.knowledgeSupplied = this.retrieved.length > 0;
    for (const entry of this.tools) if (entry.queued) entry.supplied = true;
  }

  log() {
    const meta = this.metadataOnly;
    const event = {
      request_id: this.request_id,
      revision: this.revision,
      scope: this.scope,
      invocation: this.invocation,
      provider: this.provider,
      model: this.model,
      outcome: this.outcome,
      stage: this.stage,
      delivery: this.delivery,
      duration_ms: Date.now() - this.started,
      inference_rounds: this.inferenceRounds,
      provider_calls: this.httpAttempts.length,
      http_attempts: this.httpAttempts.slice(0, 16),
      error_kind: this.errorKind,
      error_code: this.errorCode
        ? safeNaviLogText(this.errorCode, 40)
        : undefined,
      privacy: meta ? "metadata_only" : "public",
      identity: meta ? undefined : this.identity,
      references: meta ? undefined : this.references,
      knowledge_retrieved: meta
        ? undefined
        : this.retrieved.slice(0, 8).map((s) => safeNaviLogText(s, 240)),
      knowledge_supplied: this.knowledgeSupplied,
      tools: this.tools
        .slice(0, 16)
        .map(
          ({
            name,
            selection,
            status,
            observationStatus,
            source,
            supplied,
            deterministic,
            partial,
            arguments: args,
            evidence,
          }) =>
            meta
              ? {
                  name,
                  selection,
                  status,
                  observation_status: observationStatus,
                  source,
                  supplied,
                  deterministic,
                  partial,
                }
              : {
                  name,
                  selection,
                  status,
                  observation_status: observationStatus,
                  source,
                  supplied,
                  deterministic,
                  partial,
                  arguments: args,
                  evidence: supplied || deterministic ? evidence : undefined,
                }
        ),
      question: meta ? undefined : this.question,
      resolved_question:
        meta || !this.resolvedQuestion
          ? undefined
          : safeNaviLogText(this.resolvedQuestion, 450),
      reply:
        meta || !this.reply ? undefined : safeNaviLogText(this.reply, 1900),
    };
    console.info(
      `ai.ask outcome=${this.outcome} scope=${this.scope} invocation=${this.invocation}${this.provider ? ` provider=${this.provider}` : ""} ${JSON.stringify(event)}`
    );
  }
}
