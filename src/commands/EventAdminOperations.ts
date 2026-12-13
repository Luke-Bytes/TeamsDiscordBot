import { randomUUID } from "node:crypto";
import type { StandaloneEvent } from "@prisma/client";
import type { Client, Guild } from "discord.js";
import { ConfigManager } from "../ConfigManager";
import { syncEventDiscord } from "../logic/EventDiscordSync";
import { EventRequestError } from "../logic/EventRequestError";
import {
  eventQuestions,
  eventService,
  type EventInput,
  type EventQuestion,
} from "../logic/EventService";
import { eventDisplay } from "./EventPresentation";
import { teamSyncText } from "./EventTeamCommands";

export function eventDate(value: string | null): Date | null | undefined {
  if (value === null) return undefined;
  if (value.trim().toLowerCase() === "none") return null;
  if (
    !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new EventRequestError(
      "Use an ISO date with a timezone, e.g. 2027-01-30T19:00:00Z, or none."
    );
  return new Date(value);
}

export type EventAdminContext = {
  guildId: string;
  client: Client;
  guild: Guild | null;
};

async function reconcile(context: EventAdminContext) {
  try {
    const results = await syncEventDiscord(context.client, context.guildId);
    return results.get(context.guildId);
  } catch (error) {
    console.warn("[events] Change saved but reconciliation failed", error);
    return undefined;
  }
}

export type EventTransition = "open" | "close" | "reopen" | "finish";

export async function changeEventState(
  context: EventAdminContext,
  event: StandaloneEvent,
  action: EventTransition,
  expectedRevision?: number
) {
  if (event.guildId !== context.guildId)
    throw new EventRequestError("Event not found in this server.");
  if (action === "open") {
    const guild = context.guild;
    if (!guild || guild.id !== context.guildId)
      throw new EventRequestError("Use this in the event server.");
    const config = ConfigManager.getConfig();
    const channel = config.channels.eventSignUps
      ? await guild.channels.fetch(config.channels.eventSignUps)
      : null;
    const role = config.roles.eventParticipantRole
      ? await guild.roles.fetch(config.roles.eventParticipantRole)
      : null;
    if (
      !channel ||
      !channel.isTextBased() ||
      !role ||
      role.id === guild.id ||
      role.managed ||
      !role.editable
    )
      throw new EventRequestError(
        "Configure an event text channel and a participant role the bot can manage before opening."
      );
  }
  await eventService[action](context.guildId, event.id, expectedRevision);
  const teams = await reconcile(context);
  if (action === "finish")
    return `Event finished.\n${teams ? teamSyncText(teams) : "Team updates are pending. Use /event team sync."}`;
  return `${action === "close" ? "Registration is closed." : "Registration is open."}${teams?.complete === true ? "" : " Team updates may still be pending; use /event team sync if needed."}`;
}

export async function saveEventMetadata(
  context: EventAdminContext,
  userId: string,
  target:
    | {
        event: StandaloneEvent;
        patch: Partial<EventInput>;
        expectedRevision?: number;
      }
    | { input: EventInput }
) {
  const event =
    "input" in target
      ? await eventService.create(context.guildId, userId, target.input)
      : await eventService.update(
          context.guildId,
          target.event.id,
          target.patch,
          target.expectedRevision
        );
  const teams = await reconcile(context);
  return {
    event,
    warning:
      teams?.complete === true
        ? ""
        : " Team updates may still be pending; use /event team sync if needed.",
  };
}

export type QuestionMutation =
  | { action: "add"; question: Omit<EventQuestion, "id"> }
  | { action: "edit"; id: string; patch: Partial<Omit<EventQuestion, "id">> }
  | { action: "remove"; id: string }
  | { action: "move"; id: string; position: number };

export async function changeEventQuestion(
  guildId: string,
  event: StandaloneEvent,
  change: QuestionMutation
) {
  const questions = eventQuestions(event).map((question) => ({ ...question }));
  if (change.action === "add") {
    questions.push({ ...change.question, id: randomUUID() });
  } else {
    const index = questions.findIndex((question) => question.id === change.id);
    if (index < 0) throw new EventRequestError("Question no longer exists.");
    if (change.action === "remove") questions.splice(index, 1);
    else if (change.action === "move") {
      if (
        !Number.isInteger(change.position) ||
        change.position < 0 ||
        change.position >= questions.length
      )
        throw new EventRequestError("Position is outside this form.");
      questions.splice(change.position, 0, questions.splice(index, 1)[0]);
    } else {
      questions[index] = { ...questions[index], ...change.patch };
    }
  }
  for (const question of questions)
    if (question.type.endsWith("TEXT")) delete question.options;
  await eventService.setQuestions(
    guildId,
    event.id,
    questions,
    event.formRevision
  );
  return event.state === "CLOSED"
    ? "Questions saved. Preview the form before reopening."
    : "Questions saved. Preview the form before opening.";
}

export async function promoteEventReserve(
  context: EventAdminContext,
  event: StandaloneEvent,
  userId: string,
  expected?: { signupId: string; revision: number }
) {
  const signup = await eventService.promoteReserve(
    context.guildId,
    event.id,
    userId,
    expected
  );
  const teams = await reconcile(context);
  return `${eventDisplay(signup.minecraftUsername)} is now confirmed for ${eventDisplay(event.title)}.${signup.capacityIncreasedTo !== null ? ` Event capacity increased to ${signup.capacityIncreasedTo}.` : ""}${teams?.complete === true ? "" : " Team updates may still be pending; use /event team sync if needed."}`;
}
