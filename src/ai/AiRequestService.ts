import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  Client,
  Guild,
} from "discord.js";
import { ConfigManager } from "../ConfigManager";
import { prismaClient } from "../database/prismaClient";
import { validHistoricalIgn } from "./HistoricalStatsClient";
import type { MentionedPlayer } from "./AiPlayerReferences";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { AiSettings, getAiSettings } from "./AiConfig";
import { selectAiProvider } from "./AiProviderSelection";
import { AiAdmission } from "./Admission";
import { answerAiQuestion, safeDiscordText } from "./AiAssistant";
import { AiCaller } from "./AiTools";
import { getGameDiscordDiagnostics } from "./GameDiscordRead";
import { buildApprovedKnowledge, KnowledgeChunk } from "./Knowledge";
import { NaviTrace } from "./NaviTrace";
import { naviEasterEgg } from "./NaviEasterEggs";

// These checks apply to both entry points, before admission or any provider read.
const CREDENTIAL_INPUT =
  /(?:gsk_[a-zA-Z0-9_-]{16,}|sk-[a-zA-Z0-9_-]{16,}|AIza[a-zA-Z0-9_-]{20,}|(?:MC_AI_[A-Z0-9_]+|BOT_TOKEN|DATABASE_URL)\s*=|-----BEGIN .*PRIVATE KEY-----)/i;

export function validAiQuestion(question: string): boolean {
  const trimmed = question.trim();
  return (
    trimmed.length >= 3 &&
    trimmed.length <= 450 &&
    !CREDENTIAL_INPUT.test(trimmed)
  );
}

/** Only a fresh member of the configured home guild can be mapped to a linked IGN. */
export async function getLinkedIgnForGuildMention(
  guild: Guild,
  discordUserId: string
): Promise<MentionedPlayer> {
  if (!/^\d{17,20}$/.test(discordUserId)) return { status: "unavailable" };
  try {
    const member = await guild.members.fetch({
      user: discordUserId,
      force: true,
    });
    if (!member || member.user.bot) return { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
  try {
    const player = await prismaClient.player.findUnique({
      where: { discordSnowflake: discordUserId },
      select: { latestIGN: true },
    });
    return validHistoricalIgn(player?.latestIGN)
      ? { status: "linked", ign: player.latestIGN }
      : { status: "unlinked" };
  } catch {
    return { status: "unavailable" };
  }
}

export type AiRequest = {
  question: string;
  userId: string;
  guild: Guild;
  client: Client;
  scope: "dm" | "guild";
  invocation: "slash" | "mention";
  hasAttachment?: boolean;
  /** Discord-specific initial acknowledgement (defer or typing). */
  onAdmitted: () => Promise<void>;
  /** Discord-specific delivery (ephemeral preflight or public reply). */
  respond: (text: string, admitted: boolean) => Promise<void>;
};

export class AiRequestService {
  // Exactly one process-local admission shared by /ask and @Navi when invoked
  // through the same AskCommand instance. No independent mention limiter.
  private readonly admission: AiAdmission;
  private knowledge?: KnowledgeChunk[];
  private commandCatalogue?: {
    expiresAt: number;
    value: {
      status: "ok";
      commands: string[];
      paths: string[];
      total: number;
      truncated: boolean;
    };
  };

  constructor(private readonly injectedSettings?: AiSettings) {
    this.admission = new AiAdmission(
      injectedSettings?.dailyRequestLimit ?? getAiSettings().dailyRequestLimit
    );
  }

  getSettings(): AiSettings {
    return this.injectedSettings ?? getAiSettings();
  }

  private async respondBeforeAdmission(request: AiRequest, content: string) {
    try {
      await request.respond(content, false);
    } catch {
      // Deleted messages or missing permissions must not reject the event listener.
      console.warn(
        `ai.ask outcome=delivery_failed invocation=${request.invocation}`
      );
    }
  }

  async handle(request: AiRequest): Promise<void> {
    const config = this.getSettings();
    if (!config.enabled) {
      await this.respondBeforeAdmission(
        request,
        "The AI assistant is not enabled. Use /help, /stats or /season view."
      );
      return;
    }
    const question = request.question.trim();
    if (!validAiQuestion(question)) {
      await this.respondBeforeAdmission(
        request,
        "Please enter a short question without credentials or private data."
      );
      return;
    }
    const admission = this.admission.tryAcquire(
      request.userId,
      request.guild.id
    );
    if (!admission.ok) {
      const content =
        admission.reason === "user_cooldown"
          ? `Give me ${admission.retryAfterSeconds} more second${admission.retryAfterSeconds === 1 ? "" : "s"} before asking again.`
          : admission.reason === "user_minute_limit"
            ? `You've reached 5 questions in a minute. Try again in ${admission.retryAfterSeconds} second${admission.retryAfterSeconds === 1 ? "" : "s"}.`
            : admission.reason === "user_inflight"
              ? "I'm still working on your previous question."
              : admission.reason === "daily_limit"
                ? "Navi's daily AI request limit has been reached. Try again after 00:00 UTC."
                : "Navi is handling other questions right now. Try again shortly.";
      await this.respondBeforeAdmission(request, content);
      console.info(
        `ai.ask outcome=denied scope=${request.scope} reason=${admission.reason}${admission.retryAfterSeconds === undefined ? "" : ` retry_after_s=${admission.retryAfterSeconds}`} invocation=${request.invocation}`
      );
      return;
    }

    const trace = new NaviTrace(request.scope, request.invocation, question);
    trace.stage = "acknowledgement";
    let acknowledged = false;
    let deliveryAttempted = false;
    const deliver = async (content: string) => {
      deliveryAttempted = true;
      trace.reply = content;
      trace.delivery = "failed";
      await request.respond(content, true);
      trace.delivery = "delivered";
    };
    try {
      await request.onAdmitted();
      acknowledged = true;
      // Caller identity and privileges are never sourced from the question.
      // Re-fetch before answering and during every tool round.
      const verifyMembership: AiCaller["verifyMembership"] = async () => {
        try {
          const member = await request.guild.members.fetch({
            user: request.userId,
            force: true,
          });
          return {
            member: Boolean(member),
            organiser: PermissionsUtil.hasRole(member, "organiserRole"),
          };
        } catch {
          return { member: false, organiser: false };
        }
      };
      trace.stage = "membership";
      const membership = await verifyMembership();
      // Protected diagnostic reads suppress content logging inside the assistant.
      if (!membership.member) {
        trace.outcome = "membership_failed";
        trace.protect();
        await deliver("Unable to verify server membership. Try again later.");
        return;
      }

      if (
        request.hasAttachment &&
        /\b(?:picture|image|screenshot|photo|attachment)\b/i.test(question)
      ) {
        trace.outcome = "unsupported_attachment";
        await deliver(
          "I can read your message, but not the attached image. Describe what it shows and I can help interpret it."
        );
        return;
      }
      const easterEgg = request.hasAttachment
        ? undefined
        : naviEasterEgg(question);
      if (easterEgg) {
        trace.outcome = "deterministic";
        trace.stage = "answer";
        await deliver(easterEgg);
        return;
      }
      trace.stage = "provider_selection";
      const selected = selectAiProvider({
        settings: config,
        fetchImpl: async (input, init) => {
          const attempt: { round: number; status?: number } = {
            round: trace.inferenceRounds,
          };
          trace.httpAttempts.push(attempt);
          const response = await fetch(input, init);
          attempt.status = response.status;
          return response;
        },
      });
      if (!selected.ok) {
        trace.outcome = "provider_unconfigured";
        await deliver(
          selected.reason === "cloudflare-account"
            ? "AI setup is incomplete: ask an administrator to set ai.cloudflareAccountId for Cloudflare Workers AI."
            : "No AI provider is configured. Ask an administrator to add a Groq, Gemini or Cloudflare credential."
        );
        return;
      }
      trace.provider = selected.provider;
      trace.model = selected.model;
      trace.stage = "knowledge";
      this.knowledge ??= buildApprovedKnowledge(process.cwd());
      const caller: AiCaller = {
        discordUserId: request.userId,
        guildId: request.guild.id,
        verifyMembership,
        resolveMentionedPlayer: (id) =>
          getLinkedIgnForGuildMention(request.guild, id),
        inspectGameDiscord: (focus, targetIGN) =>
          getGameDiscordDiagnostics(request.guild, focus, targetIGN),
        listCommands: async () => {
          if (
            this.commandCatalogue &&
            this.commandCatalogue.expiresAt > Date.now()
          )
            return this.commandCatalogue.value;
          try {
            const registered = ConfigManager.getConfig().dev.enabled
              ? await request.guild.commands.fetch()
              : await request.client.application?.commands.fetch();
            if (!registered) return { status: "unavailable" as const };
            const definitions = registered.filter(
              (command) => command.type === ApplicationCommandType.ChatInput
            );
            const commands = definitions
              .map(
                (command) =>
                  `/${command.name}: ${command.description.slice(0, 42)}`
              )
              .sort((a, b) => a.localeCompare(b));
            const paths = [...definitions.values()].flatMap((command) => {
              const root = `/${command.name}`;
              const paths = [root];
              for (const option of command.options) {
                if (option.type === ApplicationCommandOptionType.Subcommand)
                  paths.push(`${root} ${option.name}`);
                if (
                  option.type === ApplicationCommandOptionType.SubcommandGroup
                )
                  for (const nested of option.options ?? [])
                    if (nested.type === ApplicationCommandOptionType.Subcommand)
                      paths.push(`${root} ${option.name} ${nested.name}`);
              }
              return paths;
            });
            const value = {
              status: "ok" as const,
              commands: commands.slice(0, 60),
              paths,
              total: commands.length,
              truncated: commands.length > 60,
            };
            this.commandCatalogue = { expiresAt: Date.now() + 180_000, value };
            return value;
          } catch {
            return { status: "unavailable" as const };
          }
        },
        listOrganisers: async () => {
          if (request.guild.memberCount > 3000)
            return { status: "unavailable" as const };
          try {
            const members = await request.guild.members.fetch();
            const names = members
              .filter(
                (member) =>
                  !member.user.bot &&
                  PermissionsUtil.hasRole(member, "organiserRole")
              )
              .map((member) => member.displayName.slice(0, 32))
              .sort((a, b) => a.localeCompare(b));
            return {
              status: "ok" as const,
              names: names.slice(0, 40),
              total: names.length,
              truncated: names.length > 40,
            };
          } catch {
            return { status: "unavailable" as const };
          }
        },
      };
      const result = await answerAiQuestion({
        question,
        organiser: membership.organiser,
        caller,
        knowledge: this.knowledge,
        infer: selected.infer,
        trace,
      });
      const delivered =
        safeDiscordText(result.text, result.trustedLinks) ||
        "No verified answer was available.";
      trace.outcome = result.failureKind
        ? "provider_failed"
        : (result.kind ??
          (trace.inferenceRounds ? "completed" : "deterministic"));
      trace.errorKind = result.failureKind;
      trace.errorCode = result.failureCode;
      if (!result.failureKind && result.kind !== "read_failed")
        trace.stage = "answer";
      await deliver(delivered);
    } catch {
      if (!deliveryAttempted) {
        try {
          trace.reply =
            "AI is unavailable; /stats and /leaderboards still work.";
          trace.delivery = "failed";
          await request.respond(trace.reply, acknowledged);
          trace.delivery = "delivered";
        } catch {
          // Discord message may be deleted or interaction expired; no fallback sends.
        }
      }
      // Never attempt a second reply if Discord already rejected the first.
      if (trace.delivery === "failed" && deliveryAttempted)
        trace.stage = "delivery";
      else trace.outcome = "failed";
    } finally {
      admission.release();
      trace.log();
    }
  }
}
