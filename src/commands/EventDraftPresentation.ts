import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Message,
  MessageCreateOptions,
  MessageEditOptions,
  MessageFlags,
} from "discord.js";
import type { EventSignup, StandaloneEvent } from "@prisma/client";
import { eventDraftService, EventDraftView } from "../logic/EventDraftService";
import { hasCurrentEventDraftDisclosure } from "../logic/EventDraftDisclosure";
import {
  EVENT_DRAFT_MESSAGE_MARKER,
  getEventPickingOwnership,
} from "../logic/EventPickingOwnership";
import { eventQuestions } from "../logic/EventService";

export const EVENT_DRAFT_CONTROL = "event_draft:";
type DraftAnswerRow = Pick<
  EventSignup,
  | "id"
  | "status"
  | "answers"
  | "draftDisclosureVersion"
  | "acceptedFormRevision"
>;
const tails = new Map<string, Promise<void>>();

// Neutralise markdown, mentions, line breaks and invisible formatting controls.
export function draftText(value: string, limit = 100): string {
  return value
    .replace(/[\r\n\t\p{Cf}]/gu, " ")
    .replace(/[@<>`*_~|\\\[\]#]/g, (c) =>
      c === "@" ? "＠" : c === "<" ? "‹" : c === ">" ? "›" : "\\" + c
    )
    .slice(0, limit);
}

export function publicDraftAnswers(
  event: StandaloneEvent,
  signup: DraftAnswerRow,
  selected: readonly string[]
): string[] {
  // An edited question may have the same ID but different semantics. Without
  // a per-question revision history, hide all answers from older form revisions.
  if (
    !hasCurrentEventDraftDisclosure(signup) ||
    signup.acceptedFormRevision !== event.formRevision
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
      65
    );
    return answer ? [`${draftText(q.label, 35)}: ${answer}`] : [];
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
    if (page.length + heading.length + 1 + (lines[0]?.length ?? 0) + 1 > 1200)
      flush();
    append(heading);
    for (const line of lines) {
      if (page.length + line.length + 1 > 1200) {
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
  const turn = nextTurn && view.teams.find((t) => t.id === nextTurn.teamId);
  const status =
    view.configurationIssue || draft.invalidationReason
      ? "Invalidated — organiser must cancel and restart."
      : draft.status.replace(/_/g, " ");
  const header = `${draftText(event.title, 150)} — ${draft.format} — ${status}\nPicks: ${draft.pickCount}; available: ${view.eligiblePlayers.length}${turn && nextTurn ? `\nCurrent captain: ${names.get(nextTurn.captainSignupId) ?? "Unknown"} (${draftText(turn.name)})\nPick by typing Minecraft IGN or Discord mention.` : ""}`;
  const teams = paginate(
    view.teams.map((team) => ({
      heading: `**${draftText(team.name)}** — ${team.memberships.filter((m) => m.kind !== "NON_PLAYING_CAPTAIN").length}/${team.playingCapacity ?? "∞"} playing`,
      lines: [...team.memberships]
        .sort(
          (a, b) => Number(a.kind === "PLAYER") - Number(b.kind === "PLAYER")
        )
        .map(
          (m) =>
            `  ${names.get(m.signupId) ?? "Unknown"}${m.kind === "PLAYER" ? "" : m.kind === "NON_PLAYING_CAPTAIN" ? " (non-playing captain)" : " (captain)"}`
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
        heading: `**${draftText(p.minecraftUsername, 40)}**`,
        lines:
          signup?.status === "CONFIRMED"
            ? publicDraftAnswers(event, signup, draft.selectedQuestionIds).map(
                (a) => "  " + a
              )
            : [],
      };
    })
  );
  return { header, teams, pool };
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
  return {
    content: `${marker}\n${kind === "teams" ? pages.header : "Available players — " + draft.status.replace(/_/g, " ")}\nPage ${page + 1}/${list.length}\n${list[page]}`,
    allowedMentions: { parse: [] },
    flags: MessageFlags.SuppressEmbeds,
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
        m.author.id === client.user?.id && m.content.startsWith(marker + "\n");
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
        ? Number(message?.content.match(/^Page (\d+)\/\d+$/m)?.[1] ?? 1) - 1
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
        if (
          message.content !== next.content ||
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
