import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Message,
  MessageCreateOptions,
  MessageEditOptions,
  EmbedBuilder,
} from "discord.js";
import type { EventSignup, StandaloneEvent } from "@prisma/client";
import { eventDraftService, EventDraftView } from "../logic/EventDraftService";
import {
  EVENT_DRAFT_MESSAGE_MARKER,
  getEventPickingOwnership,
} from "../logic/EventPickingOwnership";
import { eventQuestions } from "../logic/EventService";
import { eventStatusLabel } from "../util/DiscordPresentation";
import { hasCurrentEventDraftDisclosure } from "../logic/EventDraftDisclosure";

export const EVENT_DRAFT_CONTROL = "event_draft:";
type DraftAnswerRow = Pick<
  EventSignup,
  | "id"
  | "status"
  | "answers"
  | "acceptedFormRevision"
  | "draftDisclosureVersion"
>;
const tails = new Map<string, Promise<void>>();

// Neutralise markdown, mentions, line breaks and invisible formatting controls.
export function draftText(value: string, limit = 100): string {
  const escaped = value
    .replace(/[\r\n\t\p{Cf}]/gu, " ")
    .replace(/[@<>`*_~|\\[\]#]/g, (c) =>
      c === "@" ? "＠" : c === "<" ? "‹" : c === ">" ? "›" : "\\" + c
    );
  return escaped.length <= limit
    ? escaped
    : escaped.slice(0, limit - 1).replace(/\\+$/, "") + "…";
}

export function publicDraftAnswers(
  event: StandaloneEvent,
  signup: DraftAnswerRow,
  selected: readonly string[]
): string[] {
  if (
    signup.status !== "CONFIRMED" ||
    signup.acceptedFormRevision !== event.formRevision ||
    !hasCurrentEventDraftDisclosure(signup)
  )
    return [];
  const answers = signup.answers as Record<string, unknown> | null;
  if (!answers || typeof answers !== "object") return [];
  return eventQuestions(event).flatMap((q) => {
    if (!selected.includes(q.id)) return [];
    const value = answers[q.id];
    if (q.type === "MULTI_CHOICE") {
      if (
        !Array.isArray(value) ||
        !value.every((v) => typeof v === "string" && q.options?.includes(v))
      )
        return [];
    } else if (
      typeof value !== "string" ||
      (q.type === "SINGLE_CHOICE" && !q.options?.includes(value))
    )
      return [];
    const answer = draftText(
      Array.isArray(value) ? value.join(", ") : String(value),
      180
    );
    return answer ? [`**${draftText(q.label, 120)}:** ${answer}`] : [];
  });
}

/** Each continuation repeats its player or team heading. No field, line or
 * player name is cut in half to meet the Discord message limit. */
function paginate(groups: { heading: string; lines: string[] }[]): string[] {
  const pages: string[] = [];
  let page = "";
  const flush = () => {
    if (page) pages.push(page);
    page = "";
  };
  const append = (line: string) => {
    page += (page ? "\n" : "") + line;
  };
  for (const { heading, lines } of groups) {
    if (page.length + heading.length + 2 + (lines[0]?.length ?? 0) + 1 > 3000)
      flush();
    if (page) page += "\n";
    append(heading);
    for (const line of lines) {
      if (page.length + line.length + 1 > 3000) {
        flush();
        append(heading + " (continued)");
      }
      append(line);
    }
  }
  flush();
  return pages.length ? pages : ["(none)"];
}

export function draftPages(
  event: StandaloneEvent,
  view: EventDraftView,
  roster: DraftAnswerRow[]
) {
  const { draft, nextTurn } = view;
  const names = new Map(
    view.roster.map((r) => [r.id, draftText(r.minecraftUsername, 40)])
  );
  const turn =
    draft.status === "ACTIVE" &&
    !view.configurationIssue &&
    !draft.invalidationReason &&
    nextTurn &&
    view.teams.find((t) => t.id === nextTurn.teamId);
  const status =
    draft.status === "INVALIDATED" ||
    ((draft.status === "ACTIVE" || draft.status === "AWAITING_CONFIRMATION") &&
      !!(view.configurationIssue || draft.invalidationReason))
      ? "Invalidated — organiser must cancel and restart."
      : eventStatusLabel(draft.status);
  const header = `**${draft.format === "SNAKE" ? "Snake" : "Standard"} draft** · ${status}\n**Picks:** ${draft.pickCount} · **Available:** ${view.eligiblePlayers.length}${turn && nextTurn ? `\n\n**Current captain:** ${names.get(nextTurn.captainSignupId) ?? "Unknown"} — ${draftText(turn.name)}\nPick by typing a Minecraft IGN or Discord mention.` : ""}`;
  const teams = paginate(
    view.teams.map((team) => ({
      heading: `**${draftText(team.name)}** — ${team.memberships.filter((m) => m.kind !== "NON_PLAYING_CAPTAIN").length}/${team.playingCapacity ?? "∞"} playing`,
      lines: [...team.memberships]
        .sort(
          (a, b) => Number(a.kind === "PLAYER") - Number(b.kind === "PLAYER")
        )
        .map(
          (m) =>
            `• ${names.get(m.signupId) ?? "Unknown"}${m.kind === "PLAYER" ? "" : m.kind === "NON_PLAYING_CAPTAIN" ? " (non-playing captain)" : " (captain)"}`
        ),
    }))
  );
  const rows = new Map(roster.map((r) => [r.id, r]));
  const pool = paginate(
    (draft.status === "ACTIVE" && !view.configurationIssue
      ? view.eligiblePlayers
      : []
    ).map((p) => {
      const signup = rows.get(p.id);
      return {
        heading: `• **${draftText(p.minecraftUsername, 40)}**`,
        lines:
          signup?.status === "CONFIRMED"
            ? publicDraftAnswers(event, signup, draft.selectedQuestionIds).map(
                (a) => "↳ " + a
              )
            : [],
      };
    })
  );
  return { title: draftText(event.title, 150), header, teams, pool };
}

export function draftPayload(
  view: EventDraftView,
  pages: ReturnType<typeof draftPages>,
  kind: "teams" | "pool",
  requested: number
) {
  const { draft } = view;
  const list = pages[kind];
  const page = Math.max(0, Math.min(requested, list.length - 1));
  const marker = `${EVENT_DRAFT_MESSAGE_MARKER}:${draft.runId}:${kind}`;
  const control = (action: string) =>
    `${EVENT_DRAFT_CONTROL}${draft.runId}:${draft.revision}:${action}`;
  const buttons: ButtonBuilder[] = [];
  if (
    list.length > 1 &&
    ["ACTIVE", "AWAITING_CONFIRMATION", "INVALIDATED"].includes(draft.status)
  ) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(control(`${kind}:${Math.max(0, page - 1)}`))
        .setLabel("Previous")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page === 0)
    );
    buttons.push(
      new ButtonBuilder()
        .setCustomId(control(`${kind}:${Math.min(list.length - 1, page + 1)}`))
        .setLabel("Next")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page === list.length - 1)
    );
  }
  if (
    kind === "teams" &&
    draft.status === "AWAITING_CONFIRMATION" &&
    !view.configurationIssue
  )
    buttons.push(
      new ButtonBuilder()
        .setCustomId(control("confirm"))
        .setLabel("Organiser: confirm teams")
        .setStyle(ButtonStyle.Success)
    );
  const description = [
    kind === "teams" ? pages.header : "",
    list.length > 1 ? `**Page ${page + 1}/${list.length}**` : "",
    list[page],
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    content: "",
    embeds: [
      new EmbedBuilder()
        .setTitle(
          kind === "teams"
            ? `${pages.title} — Team draft`
            : `Available players (${draft.status === "ACTIVE" && !view.configurationIssue ? view.eligiblePlayers.length : 0})`
        )
        .setColor(
          draft.status === "INVALIDATED"
            ? 0xed4245
            : draft.status === "COMPLETED" ||
                draft.status === "AWAITING_CONFIRMATION"
              ? 0x57f287
              : 0x5865f2
        )
        .setDescription(description)
        .setFooter({ text: marker }),
    ],
    allowedMentions: { parse: [] },
    flags: [],
    components: buttons.length
      ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)]
      : [],
  } satisfies MessageCreateOptions & MessageEditOptions;
}

/** Serialize presentation writes and reload the authoritative revision inside
 * the queue. A stale caller cannot publish an earlier draft snapshot. */
export async function refreshEventDraft(
  client: Client,
  guildId: string,
  eventId: string,
  pagination?: {
    runId: string;
    revision: number;
    kind: "teams" | "pool";
    page: number;
    messageId: string;
  }
) {
  const previous = tails.get(guildId) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  tails.set(guildId, tail);
  await previous;
  try {
    const snapshot = await eventDraftService.getDraftDisplay(guildId, eventId);
    if (!snapshot?.view.draft.pickingChannelId) return;
    const { view, event, roster } = snapshot;
    const { draft } = view;
    if (
      pagination &&
      (pagination.runId !== draft.runId ||
        pagination.revision !== draft.revision)
    )
      throw new Error("Stale draft display. Use /event draft status.");
    const channel = await client.channels.fetch(draft.pickingChannelId!, {
      force: true,
    });
    if (
      !channel ||
      channel.type !== ChannelType.GuildText ||
      channel.guildId !== guildId
    )
      throw new Error("Event picking channel is unavailable.");
    const pages = draftPages(event, view, roster);
    const control = {
      guildId,
      eventId,
      runId: draft.runId,
      expectedRevision: draft.revision,
    };
    const terminal =
      draft.status === "CANCELLED" || draft.status === "COMPLETED";
    const ids = [...draft.displayMessageIds];
    for (const [index, kind] of (["teams", "pool"] as const).entries()) {
      if (pagination && pagination.kind !== kind) continue;
      const marker = `${EVENT_DRAFT_MESSAGE_MARKER}:${draft.runId}:${kind}`;
      const owns = (m: Message) =>
        m.author.id === client.user?.id &&
        (m.content.startsWith(marker + "\n") ||
          m.embeds?.some((embed) => embed.footer?.text === marker));
      let message: Message | undefined;
      if (ids[index]) {
        try {
          const found = await channel.messages.fetch({
            message: ids[index],
            force: true,
          });
          if (owns(found)) message = found;
        } catch (error) {
          if ((error as { code?: number }).code !== 10008) throw error;
        }
      }
      if (pagination && message?.id !== pagination.messageId)
        throw new Error("Stale draft display.");
      if (!message) {
        const recent = await channel.messages.fetch({ limit: 100 });
        message = recent.find(owns);
      }
      // The current page survives routine reconciliation; a new turn resets
      // it so the latest captain/team and available roster are visible.
      const revisionPrefix = `${EVENT_DRAFT_CONTROL}${draft.runId}:${draft.revision}:`;
      const sameRevision = message?.components.some((row) =>
        row.components.some(
          (component) =>
            "customId" in component &&
            component.customId?.startsWith(revisionPrefix)
        )
      );
      const previousPage = sameRevision
        ? Number(
            (message?.embeds?.[0]?.description ?? message?.content)?.match(
              /^(?:\*\*)?Page (\d+)\/\d+(?:\*\*)?$/m
            )?.[1] ?? 1
          ) - 1
        : 0;
      const next = draftPayload(
        view,
        pages,
        kind,
        pagination?.page ?? previousPage
      );
      // If picks/withdrawals/cancellation raced the history read, do not
      // publish a stale snapshot or create a display for a released run.
      const latest = await eventDraftService.getDraft(guildId, eventId);
      if (
        !latest ||
        latest.draft.runId !== draft.runId ||
        latest.draft.revision !== draft.revision
      )
        throw new Error("Draft changed during display refresh. Retry status.");
      if (message) {
        const currentEmbed = message.embeds?.[0];
        const nextEmbed = next.embeds[0].toJSON();
        if (
          message.content !== next.content ||
          message.flags?.has("SuppressEmbeds") ||
          message.embeds?.length !== 1 ||
          currentEmbed?.title !== nextEmbed.title ||
          currentEmbed?.description !== nextEmbed.description ||
          currentEmbed?.color !== nextEmbed.color ||
          currentEmbed?.footer?.text !== nextEmbed.footer?.text ||
          JSON.stringify(message.components.map((c) => c.toJSON())) !==
            JSON.stringify(next.components.map((c) => c.toJSON()))
        )
          await message.edit(next);
      } else {
        // Never recreate historical displays once ownership has been released.
        if (terminal) continue;
        message = await channel.send(next);
      }
      if (ids[index] !== message.id) {
        while (ids.length <= index) ids.push("");
        ids[index] = message.id;
        if (!(await eventDraftService.recordDisplayMessages(control, ids)))
          throw new Error(
            "Draft changed during display refresh. Retry status."
          );
      }
    }
  } finally {
    release();
    if (tails.get(guildId) === tail) tails.delete(guildId);
  }
}

export async function recoverEventDraftDisplay(
  client: Client,
  guildId: string
) {
  try {
    const owner = await getEventPickingOwnership(guildId);
    if (owner) await refreshEventDraft(client, guildId, owner.draft.eventId);
  } catch {
    console.warn("[events] Draft display recovery pending");
  }
}
