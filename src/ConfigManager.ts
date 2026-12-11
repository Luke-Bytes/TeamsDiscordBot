import { writeFileSync } from "fs";
import conf from "../config.json";

export type TierListImageConfig = {
  enabled?: boolean;
  postChannel?: keyof Config["channels"] | string;
  headUrlTemplate?: string;
  width?: number;
  labelColumnWidth?: number;
  baseRowHeight?: number;
  cellSize?: number;
  gap?: number;
  padding?: number;
  fontSize?: number;
  minFontSize?: number;
  maxImageHeight?: number;
  maxFileBytes?: number;
};

export type TierListConfig = {
  questionChannel?: keyof Config["channels"] | string;
  questionWindowSeconds?: number;
  maxCommunityAnswersPerPlayer?: number;
  askCommunityEveryNPlayers?: number;
  limitedSampleGamesThreshold?: number;
  limitedSampleAutomaticTiers?: Array<"C" | "D">;
  limitedSampleCommunityTier?: "B";
  limitedSampleCommunityQuestionRequiredForB?: boolean;
  consistencyEveryNPlacements?: number;
  enabledCommunityQuestions?: boolean;
  autoAdvanceSeconds?: number;
  rerateVoteThreshold?: number;
  rerateJustificationMaxLength?: number;
  playedRecentlyDefault?: boolean;
  playedRecentlyMonths?: number;
  curveTargets?: Partial<Record<"S" | "A" | "B" | "C" | "D" | "E", number>>;
  image?: TierListImageConfig;
};

export type OllamaConfig = {
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  temperature?: number;
};

export type ResolvedTierListConfig = Required<Omit<TierListConfig, "image">> & {
  image: Required<TierListImageConfig>;
};

export type ResolvedOllamaConfig = Required<OllamaConfig>;

export const DEFAULT_TIER_LIST_CONFIG: ResolvedTierListConfig = {
  questionChannel: "botCommands",
  questionWindowSeconds: 30,
  maxCommunityAnswersPerPlayer: 5,
  askCommunityEveryNPlayers: 1,
  limitedSampleGamesThreshold: 6,
  limitedSampleAutomaticTiers: ["C", "D"],
  limitedSampleCommunityTier: "B",
  limitedSampleCommunityQuestionRequiredForB: true,
  consistencyEveryNPlacements: 10,
  enabledCommunityQuestions: true,
  autoAdvanceSeconds: 15,
  rerateVoteThreshold: 3,
  rerateJustificationMaxLength: 500,
  playedRecentlyDefault: false,
  playedRecentlyMonths: 6,
  curveTargets: {
    S: 0.02,
    A: 0.08,
    B: 0.2,
    C: 0.4,
    D: 0.2,
    E: 0.1,
  },
  image: {
    enabled: true,
    postChannel: "botCommands",
    headUrlTemplate: "https://mc-heads.net/avatar/{identifier}/{size}.png",
    width: 1816,
    labelColumnWidth: 223,
    baseRowHeight: 180,
    cellSize: 108,
    gap: 18,
    padding: 24,
    fontSize: 24,
    minFontSize: 12,
    maxImageHeight: 4096,
    maxFileBytes: 8_000_000,
  },
};

export const DEFAULT_OLLAMA_CONFIG: ResolvedOllamaConfig = {
  enabled: true,
  baseUrl: "http://192.168.0.100:11434",
  model: "qwen3:14b",
  timeoutMs: 60000,
  temperature: 0,
};

export type Config = {
  mvpBonus: number;
  captainBonus: number;
  underdogMultiplier: number;
  roles: {
    eventParticipantRole?: string;
    blueTeamRole: string;
    redTeamRole: string;
    captainRole: string;
    organiserRole: string;
    clanLeaderRole: string;
    spectatorRole: string;
    gameNotify: string;
  };
  channels: {
    eventSignUps?: string;
    eventCategory?: string;
    registration: string;
    announcements: string;
    gameFeed: string;
    botCommands: string;
    teamPickingVC: string;
    teamPickingChat: string;
    redTeamVC: string;
    blueTeamVC: string;
    redTeamChat: string;
    blueTeamChat: string;
    temporaryVoiceCategory: string;
  };
  dev: {
    enabled: boolean;
    guildId: string;
  };
  tierList?: TierListConfig;
  wiki?: {
    mapImageBaseUrl?: string;
    mapImageDir?: string;
  };
  llm?: {
    ollama?: OllamaConfig;
  };
  /** Enabling /ask acknowledges external provider egress of approved question/context data. */
  ai?: {
    enabled?: boolean;
    /** Explicit @bot questions in the home guild; defaults to enabled with AI. */
    mentionEnabled?: boolean;
    /** Extra channel IDs to ignore, in addition to the built-in exclusions. */
    mentionExcludedChannels?: string[];
    /** Required only for Cloudflare Workers AI; never an API token. */
    cloudflareAccountId?: string;
  };
};

export class ConfigManager {
  private static config: Config;

  static getConfig() {
    if (!this.config) {
      this.config = conf;
    }
    return this.config;
  }

  static writeConfig(newConfig: Config) {
    writeFileSync("./config.json", JSON.stringify(newConfig, null, 2), "utf8");
    this.config = newConfig;
  }
}
