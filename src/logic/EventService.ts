import { EventRequestError, EventUsernameRequired } from "./EventRequestError";
import { randomUUID } from "crypto";
import { assertEventGamesReadyToFinish } from "./EventGameService";
import { EVENT_DRAFT_DISCLOSURE_VERSION } from "./EventDraftDisclosure";
import {
  eventTransaction,
  lockEvent,
  EventTransaction,
} from "./EventTransaction";
import {
  assertNoActiveEventDraft,
  assertEventTeamsReadyToFinish,
  queueTeamRoleSync,
} from "./EventTeamService";
import { withdrawFromEventDraftLocked } from "./EventDraftService";
import { Prisma, StandaloneEvent, EventSignup } from "@prisma/client";
import { prismaClient } from "../database/prismaClient";
import { RegistrationIdentity } from "../database/RegistrationIdentity";
import { MojangAPI } from "../api/MojangAPI";
import {
  eventAdmissionStatus,
  effectiveEventCapacity,
  regularEventSignupOpen,
  EventAdmissionPolicy,
} from "./EventPolicy";

export type EventQuestionType =
  | "SHORT_TEXT"
  | "LONG_TEXT"
  | "SINGLE_CHOICE"
  | "MULTI_CHOICE";
export interface EventQuestion {
  id: string;
  label: string;
  type: EventQuestionType;
  required: boolean;
  options?: string[];
}
export type EventAnswers = Record<string, string | string[]>;
export interface EventInput {
  title: string;
  description: string;
  terms: string;
  startsAt?: Date | null;
  capacity?: number | null;
  signupDeadline?: Date | null;
}
export interface EventApplication {
  answers: EventAnswers;
  formRevision: number;
  acceptedTerms: boolean;
  // Supplied only by a review flow that explicitly includes this disclosure.
  draftDisclosureVersion?: number;
  minecraftUsername?: string;
  // Bound to the verified identity displayed when the form was opened.
  expectedMinecraftUUID?: string;
  editing?: boolean;
  expectedSignupUpdatedAt?: Date;
}
export function eventQuestions(
  event: Pick<StandaloneEvent, "questions">
): EventQuestion[] {
  return event.questions as unknown as EventQuestion[];
}
type PromotionEvent = Pick<
  StandaloneEvent,
  "id" | "state" | "capacity" | "signupDeadline"
>;
const policy = (event: PromotionEvent) =>
  event as unknown as EventAdmissionPolicy;

function promotionLimit(
  event: PromotionEvent,
  confirmedCount: number,
  withdrawalPlaces = 0
): number {
  if (!["OPEN", "CLOSED"].includes(event.state)) return 0;
  const capacity = effectiveEventCapacity(event.capacity);
  return capacity === null
    ? regularEventSignupOpen(policy(event), confirmedCount, new Date())
      ? Infinity
      : withdrawalPlaces
    : Math.max(0, capacity - confirmedCount);
}

export function validateEventQuestions(questions: EventQuestion[]): void {
  if (questions.length > 20)
    throw new EventRequestError("An event supports up to 20 questions.");
  const ids = new Set<string>();
  for (const q of questions) {
    if (!q.id || ids.has(q.id) || !q.label.trim() || q.label.length > 200)
      throw new EventRequestError(
        "Questions need unique IDs and labels of 1–200 characters."
      );
    ids.add(q.id);
    if (
      !["SHORT_TEXT", "LONG_TEXT", "SINGLE_CHOICE", "MULTI_CHOICE"].includes(
        q.type
      )
    )
      throw new EventRequestError("Unknown question type.");
    if (
      q.type.endsWith("CHOICE") &&
      (!q.options?.length ||
        q.options.length > 25 ||
        new Set(q.options).size !== q.options.length ||
        q.options.some((o) => !o.trim() || o.length > 100))
    )
      throw new EventRequestError(
        "Choice questions require 1–25 unique options of 1–100 characters."
      );
  }
}
export function validateEventAnswers(
  questions: EventQuestion[],
  answers: EventAnswers
): void {
  if (Object.keys(answers).some((id) => !questions.some((q) => q.id === id)))
    throw new EventRequestError("The form contains unknown answers.");
  for (const q of questions) {
    const value = answers[q.id];
    const empty =
      value === undefined ||
      (typeof value === "string" ? !value.trim() : value.length === 0);
    if (empty) {
      if (q.required)
        throw new EventRequestError(`Answer required: ${q.label}`);
      continue;
    }
    if (q.type === "MULTI_CHOICE") {
      if (
        !Array.isArray(value) ||
        new Set(value).size !== value.length ||
        value.some((v) => !q.options?.includes(v))
      )
        throw new EventRequestError(`Invalid choices: ${q.label}`);
    } else if (
      typeof value !== "string" ||
      value.length > 1000 ||
      (q.type === "SINGLE_CHOICE" && !q.options?.includes(value))
    )
      throw new EventRequestError(`Invalid answer: ${q.label}`);
  }
}

export class EventService {
  constructor(private readonly database?: typeof prismaClient) {}

  private get db() {
    return this.database ?? prismaClient;
  }
  private transaction<T>(operation: (tx: EventTransaction) => Promise<T>) {
    return eventTransaction(this.db, operation);
  }
  private lock = lockEvent;
  async create(guildId: string, createdBy: string, input: EventInput) {
    const normalized = {
      ...input,
      capacity: effectiveEventCapacity(input.capacity),
    };
    this.validateMetadata(normalized);
    return this.db.standaloneEvent.create({
      data: { ...normalized, guildId, createdBy, questions: [] },
    });
  }
  async list(guildId: string) {
    return this.db.standaloneEvent.findMany({
      where: { guildId },
      orderBy: { createdAt: "desc" },
    });
  }
  async get(guildId: string, eventId?: string): Promise<StandaloneEvent> {
    const id =
      eventId ??
      (await this.db.eventGuildState.findUnique({ where: { guildId } }))
        ?.currentEventId;
    if (!id) throw new EventRequestError("No current event has been opened.");
    const event = await this.db.standaloneEvent.findFirst({
      where: { id, guildId },
    });
    if (!event) throw new EventRequestError("Event not found in this server.");
    return { ...event, capacity: effectiveEventCapacity(event.capacity) };
  }
  private validateMetadata(input: Partial<EventInput>) {
    for (const [key, max] of [
      ["title", 200],
      ["description", 4000],
      ["terms", 12000],
    ] as const) {
      if (
        input[key] !== undefined &&
        (!input[key]!.trim() || input[key]!.length > max)
      )
        throw new EventRequestError(`${key} must contain 1–${max} characters.`);
    }
    if (
      input.capacity != null &&
      (!Number.isInteger(input.capacity) || input.capacity < 1)
    )
      throw new EventRequestError("Capacity must be a positive whole number.");
    for (const date of [input.startsAt, input.signupDeadline])
      if (date && !Number.isFinite(date.getTime()))
        throw new EventRequestError("Invalid event date.");
  }
  async update(
    guildId: string,
    eventId: string,
    patch: Partial<EventInput>,
    expectedRevision?: number
  ) {
    patch = {
      ...patch,
      ...(patch.capacity !== undefined
        ? { capacity: effectiveEventCapacity(patch.capacity) }
        : {}),
    };
    this.validateMetadata(patch);
    return this.transaction(async (tx) => {
      const event = await this.lock(tx, guildId, eventId);
      if (expectedRevision !== undefined && event.revision !== expectedRevision)
        throw new EventRequestError(
          "The event changed. Refresh before editing."
        );
      if (event.state === "FINISHED")
        throw new EventRequestError("Finished events cannot be edited.");
      if (patch.terms !== undefined && event.openedAt)
        throw new EventRequestError("Terms are frozen after opening.");
      if (
        patch.capacity != null &&
        patch.capacity <
          (await tx.eventSignup.count({
            where: { eventId, status: "CONFIRMED" },
          }))
      )
        throw new EventRequestError(
          "Capacity cannot be below the confirmed count."
        );
      const updated = await tx.standaloneEvent.update({
        where: { id: eventId },
        data: patch,
      });
      await this.promote(tx, updated);
      return updated;
    });
  }
  async deleteDraft(
    guildId: string,
    eventId: string,
    expectedRevision?: number
  ) {
    return this.transaction(async (tx) => {
      const event = await this.lock(tx, guildId, eventId);
      if (expectedRevision !== undefined && event.revision !== expectedRevision)
        throw new EventRequestError(
          "The draft changed. Review it again before deleting."
        );
      if (event.state !== "DRAFT" || event.openedAt)
        throw new EventRequestError(
          "Only unopened draft events can be deleted."
        );
      const current = await tx.eventGuildState.findUnique({
        where: { guildId },
      });
      if (current?.currentEventId === eventId)
        throw new EventRequestError("The current event cannot be deleted.");
      if (await tx.eventSignup.count({ where: { eventId } }))
        throw new EventRequestError("Events with sign-ups cannot be deleted.");

      const result = await tx.standaloneEvent.deleteMany({
        where: {
          id: eventId,
          guildId,
          state: "DRAFT",
          // MongoDB distinguishes an absent optional field from explicit null.
          // New draft events may not have an openedAt field at all.
          OR: [{ openedAt: null }, { openedAt: { isSet: false } }],
          revision: event.revision + 1,
        },
      });
      if (result.count !== 1)
        throw Object.assign(new Error("Event changed; retry."), {
          code: "EVENT_CONFLICT",
        });
      return event;
    });
  }

  async setQuestions(
    guildId: string,
    eventId: string,
    questions: EventQuestion[],
    expectedFormRevision?: number
  ) {
    validateEventQuestions(questions);
    return this.transaction(async (tx) => {
      const event = await this.lock(tx, guildId, eventId);
      if (
        expectedFormRevision !== undefined &&
        event.formRevision !== expectedFormRevision
      )
        throw new EventRequestError(
          "The form changed. Refresh before editing questions."
        );
      if (
        !["DRAFT", "CLOSED"].includes(event.state) ||
        (event.state === "DRAFT" && event.openedAt)
      )
        throw new EventRequestError(
          "Questions can only be edited in a draft or closed event. Use /event close first."
        );
      if (event.state === "CLOSED") {
        await assertNoActiveEventDraft(tx, eventId);
        // A closed event can still receive reserve applications. Keep existing
        // confirmed/reserve responses valid when its questions are revised.
        const signups = await tx.eventSignup.findMany({
          where: {
            eventId,
            status: { in: ["CONFIRMED", "RESERVE"] },
          },
          select: { answers: true },
        });
        for (const signup of signups) {
          try {
            validateEventAnswers(
              questions,
              signup.answers as unknown as EventAnswers
            );
          } catch {
            throw new EventRequestError(
              "This change would invalidate existing sign-up answers. Keep their questions and choices compatible before reopening."
            );
          }
        }
      }
      return tx.standaloneEvent.update({
        where: { id: eventId },
        data: {
          questions: questions as unknown as Prisma.InputJsonValue,
          formRevision: { increment: 1 },
        },
      });
    });
  }
  async open(guildId: string, eventId: string, expectedRevision?: number) {
    return this.transaction(async (tx) => {
      const event = await this.lock(tx, guildId, eventId);
      if (expectedRevision !== undefined && event.revision !== expectedRevision)
        throw new EventRequestError(
          "The event changed. Refresh before opening."
        );
      if (event.state !== "DRAFT")
        throw new EventRequestError("Only draft events can be opened.");
      validateEventQuestions(eventQuestions(event));
      const state = await tx.eventGuildState.upsert({
        where: { guildId },
        create: { guildId },
        update: { revision: { increment: 1 } },
      });
      if (state.currentEventId) {
        const current = await tx.standaloneEvent.findUnique({
          where: { id: state.currentEventId },
        });
        if (current && current.state !== "FINISHED")
          throw new EventRequestError(
            "Finish the current event before opening another."
          );
      }
      await tx.eventGuildState.update({
        where: { guildId },
        data: { currentEventId: eventId },
      });
      return tx.standaloneEvent.update({
        where: { id: eventId },
        data: { state: "OPEN", openedAt: new Date() },
      });
    });
  }
  private async transition(
    guildId: string,
    eventId: string,
    state: string,
    expectedRevision?: number
  ) {
    return this.transaction(async (tx) => {
      const event = await this.lock(tx, guildId, eventId);
      if (expectedRevision !== undefined && event.revision !== expectedRevision)
        throw new EventRequestError(
          "The event changed. Refresh before changing registration."
        );
      if (!["OPEN", "CLOSED"].includes(event.state))
        throw new EventRequestError("This event is not active.");
      if (state === "FINISHED") {
        await assertEventTeamsReadyToFinish(tx, event);
        await assertEventGamesReadyToFinish(tx, eventId);
      }
      const result = await tx.standaloneEvent.update({
        where: { id: eventId },
        data: {
          state,
          ...(state === "FINISHED" ? { finishedAt: new Date() } : {}),
        },
      });
      if (state === "FINISHED") {
        await tx.eventSignup.updateMany({
          where: { eventId },
          data: {
            roleSyncPending: true,
            roleSyncToken: randomUUID(),
            promotionPending: false,
          },
        });
        const memberships = await tx.eventTeamMembership.findMany({
          where: { eventId },
          select: { signupId: true },
        });
        await queueTeamRoleSync(
          tx,
          eventId,
          memberships.map((m) => m.signupId)
        );
      } else await this.promote(tx, result);
      return result;
    });
  }
  async close(guildId: string, eventId: string, expectedRevision?: number) {
    return this.transition(guildId, eventId, "CLOSED", expectedRevision);
  }
  async reopen(guildId: string, eventId: string, expectedRevision?: number) {
    return this.transition(guildId, eventId, "OPEN", expectedRevision);
  }
  async finish(guildId: string, eventId: string, expectedRevision?: number) {
    return this.transition(guildId, eventId, "FINISHED", expectedRevision);
  }
  async roster(guildId: string, eventId?: string): Promise<EventSignup[]> {
    const event = await this.get(guildId, eventId);
    const rows = await this.db.eventSignup.findMany({
      where: { eventId: event.id },
      orderBy: [{ queuedAt: "asc" }, { id: "asc" }],
    });
    if (!["OPEN", "CLOSED"].includes(event.state)) return rows;

    // Active applications display the current linked account, even if another
    // registration workflow changed Player since the event was signed up for.
    // Finished events and withdrawn applications retain their saved history.
    const ids = rows
      .filter((row) => ["CONFIRMED", "RESERVE"].includes(row.status))
      .map((row) => row.discordUserId);
    if (!ids.length) return rows;
    const players = await this.db.player.findMany({
      where: { discordSnowflake: { in: ids } },
      select: {
        discordSnowflake: true,
        primaryMinecraftAccount: true,
        latestIGN: true,
      },
    });
    const byDiscord = new Map(players.map((p) => [p.discordSnowflake, p]));
    return rows.map((row) => {
      if (!["CONFIRMED", "RESERVE"].includes(row.status)) return row;
      const player = byDiscord.get(row.discordUserId);
      return MojangAPI.validUUID(player?.primaryMinecraftAccount) &&
        player?.latestIGN
        ? {
            ...row,
            minecraftUUID: player.primaryMinecraftAccount,
            minecraftUsername: player.latestIGN,
          }
        : row;
    });
  }
  async identity(
    userId: string,
    username?: string
  ): Promise<{ uuid: string; username: string }> {
    const player = await this.db.player.findUnique({
      where: { discordSnowflake: userId },
      select: { primaryMinecraftAccount: true, latestIGN: true },
    });
    if (
      MojangAPI.validUUID(player?.primaryMinecraftAccount) &&
      player?.latestIGN &&
      (!username || username.toLowerCase() === player.latestIGN.toLowerCase())
    )
      return {
        uuid: player.primaryMinecraftAccount,
        username: player.latestIGN,
      };
    if (!username) throw new EventUsernameRequired();
    username = username.trim();
    if (!MojangAPI.validateUsername(username))
      throw new EventRequestError(
        "Enter a valid Minecraft username (up to 16 letters, numbers or underscores)."
      );
    // Fresh verification is intentional: a cached name may have a new owner.
    const uuid = await MojangAPI.usernameToUUID(username, true);
    if (!MojangAPI.validUUID(uuid))
      throw new EventRequestError(
        "Could not verify that Minecraft username. Check its spelling or retry later."
      );
    if (
      player?.primaryMinecraftAccount &&
      player.primaryMinecraftAccount.toLowerCase() !== uuid.toLowerCase()
    )
      throw new EventRequestError(
        "You already have a different linked Minecraft account."
      );
    const owner = await this.db.player.findFirst({
      where: {
        OR: RegistrationIdentity.ownershipConditions(uuid),
        NOT: { discordSnowflake: userId },
      },
      select: { id: true },
    });
    if (owner)
      throw new EventRequestError(
        "That Minecraft account is already linked to another member."
      );
    // The existing Friendly Wars identity is authoritative. A supplied
    // alias may verify to the same UUID, but must not rename the Player.
    return {
      uuid: player?.primaryMinecraftAccount || uuid,
      username:
        player?.primaryMinecraftAccount?.toLowerCase() === uuid.toLowerCase() &&
        player.latestIGN
          ? player.latestIGN
          : username,
    };
  }
  private async promote(
    tx: EventTransaction,
    event: StandaloneEvent,
    withdrawalPlaces = 0
  ) {
    if (!["OPEN", "CLOSED"].includes(event.state)) return;
    const count =
      effectiveEventCapacity(event.capacity) === null
        ? 0
        : await tx.eventSignup.count({
            where: { eventId: event.id, status: "CONFIRMED" },
          });
    const limit = promotionLimit(event, count, withdrawalPlaces);
    if (!limit) return;
    const reserves = await tx.eventSignup.findMany({
      where: { eventId: event.id, status: "RESERVE" },
      orderBy: [{ queuedAt: "asc" }, { id: "asc" }],
      select: { id: true },
      ...(Number.isFinite(limit) ? { take: limit } : {}),
    });
    // Preserve the deadline check at selection time for unlimited events.
    const selected = reserves.slice(
      0,
      effectiveEventCapacity(event.capacity) === null
        ? promotionLimit(event, count, withdrawalPlaces)
        : limit
    );
    if (selected.length)
      await tx.eventSignup.updateMany({
        where: { id: { in: selected.map((s) => s.id) } },
        data: {
          status: "CONFIRMED",
          confirmedAt: new Date(),
          roleSyncPending: true,
          roleSyncToken: randomUUID(),
          promotionPending: false,
          promotionToken: null,
        },
      });
  }
  /** Explicit organiser promotion bypasses the queue/deadline and makes room atomically. */
  async promoteReserve(
    guildId: string,
    eventId: string,
    userId: string,
    expected?: { signupId: string; revision: number }
  ) {
    return this.transaction(async (tx) => {
      const event = await this.lock(tx, guildId, eventId);
      if (expected && event.revision !== expected.revision)
        throw new EventRequestError(
          "The event changed. Review the reserve list again."
        );
      if (!["OPEN", "CLOSED"].includes(event.state))
        throw new EventRequestError("Only active events can promote reserves.");
      const signup = await tx.eventSignup.findUnique({
        where: { eventId_discordUserId: { eventId, discordUserId: userId } },
      });
      if (
        signup?.status !== "RESERVE" ||
        (expected && signup.id !== expected.signupId)
      )
        throw new EventRequestError(
          "That player does not have the selected reserve sign-up."
        );
      const capacity = effectiveEventCapacity(event.capacity);
      let capacityIncreasedTo: number | null = null;
      if (capacity !== null) {
        const confirmed = await tx.eventSignup.count({
          where: { eventId, status: "CONFIRMED" },
        });
        if (confirmed >= capacity) {
          capacityIncreasedTo = confirmed + 1;
          await tx.standaloneEvent.update({
            where: { id: eventId },
            data: { capacity: capacityIncreasedTo },
          });
        }
      }
      const promoted = await tx.eventSignup.update({
        where: { id: signup.id },
        data: {
          status: "CONFIRMED",
          confirmedAt: new Date(),
          roleSyncPending: true,
          roleSyncToken: randomUUID(),
          promotionPending: false,
          promotionToken: null,
        },
      });
      return { ...promoted, capacityIncreasedTo };
    });
  }
  async signup(
    guildId: string,
    eventId: string,
    userId: string,
    application: EventApplication
  ) {
    const identity = await this.identity(userId, application.minecraftUsername);
    if (
      application.expectedMinecraftUUID !== undefined &&
      identity.uuid.toLowerCase() !==
        application.expectedMinecraftUUID.toLowerCase()
    )
      throw new EventRequestError(
        "The verified Minecraft account changed. Restart the form."
      );
    return RegistrationIdentity.serializeMutation(() =>
      this.transaction(async (tx) => {
        const event = await this.lock(tx, guildId, eventId);
        const current = await tx.eventGuildState.findUnique({
          where: { guildId },
        });
        if (current?.currentEventId !== eventId)
          throw new EventRequestError("This is no longer the current event.");
        if (!["OPEN", "CLOSED"].includes(event.state))
          throw new EventRequestError(
            "This event is not accepting applications."
          );
        if (
          !application.acceptedTerms ||
          application.formRevision !== event.formRevision
        )
          throw new EventRequestError(
            "Review the current form and explicitly accept the terms."
          );
        if (
          application.draftDisclosureVersion !== undefined &&
          application.draftDisclosureVersion !== EVENT_DRAFT_DISCLOSURE_VERSION
        )
          throw new EventRequestError(
            "Review and accept the current event draft disclosure."
          );
        validateEventAnswers(eventQuestions(event), application.answers);
        const owner = await tx.player.findFirst({
          where: {
            OR: RegistrationIdentity.ownershipConditions(identity.uuid),
            NOT: { discordSnowflake: userId },
          },
        });
        if (owner)
          throw new EventRequestError(
            "That Minecraft account is already linked to another member."
          );
        const player = await tx.player.findUnique({
          where: { discordSnowflake: userId },
        });
        if (
          player?.primaryMinecraftAccount &&
          player.primaryMinecraftAccount.toLowerCase() !==
            identity.uuid.toLowerCase()
        )
          throw new EventRequestError(
            "Your linked Minecraft account changed; restart the form."
          );
        // Event registration must never overwrite a linked player's current
        // name. Only initialise the identity if the account is not linked yet.
        const username =
          player?.primaryMinecraftAccount?.toLowerCase() ===
            identity.uuid.toLowerCase() && player.latestIGN
            ? player.latestIGN
            : identity.username;
        const uuid = player?.primaryMinecraftAccount || identity.uuid;
        if (!player?.primaryMinecraftAccount || !player.latestIGN) {
          await tx.player.upsert({
            where: { discordSnowflake: userId },
            create: {
              discordSnowflake: userId,
              primaryMinecraftAccount: uuid,
              minecraftAccounts: [username],
              latestIGN: username,
            },
            update: {
              primaryMinecraftAccount: uuid,
              latestIGN: username,
              ...(player?.minecraftAccounts.includes(username)
                ? {}
                : { minecraftAccounts: { push: username } }),
            },
          });
        }
        await this.promote(tx, event);
        const old = await tx.eventSignup.findUnique({
          where: { eventId_discordUserId: { eventId, discordUserId: userId } },
        });
        if (
          application.editing &&
          (!old ||
            old.status === "WITHDRAWN" ||
            !application.expectedSignupUpdatedAt ||
            old.updatedAt.getTime() !==
              application.expectedSignupUpdatedAt.getTime())
        ) {
          throw new EventRequestError(
            "Your sign-up changed while editing. Restart the form."
          );
        }
        const now = new Date();
        const count = await tx.eventSignup.count({
          where: { eventId, status: "CONFIRMED" },
        });
        const status =
          old && old.status !== "WITHDRAWN"
            ? old.status
            : eventAdmissionStatus(policy(event), count, now);
        const data = {
          minecraftUUID: uuid,
          minecraftUsername: username,
          answers: application.answers as Prisma.InputJsonValue,
          acceptedFormRevision: event.formRevision,
          acceptedTermsAt: now,
          // A replacement submission without explicit disclosure acceptance is
          // not authorised for publication, even if an earlier one was.
          draftDisclosureVersion: application.draftDisclosureVersion ?? null,
          status,
          ...(old && old.status !== "WITHDRAWN"
            ? {}
            : {
                queuedAt: now,
                confirmedAt: status === "CONFIRMED" ? now : null,
                withdrawnAt: null,
                roleSyncPending: true,
                roleSyncToken: randomUUID(),
                promotionPending: false,
              }),
        };
        return tx.eventSignup.upsert({
          where: { eventId_discordUserId: { eventId, discordUserId: userId } },
          create: { ...data, eventId, discordUserId: userId, queuedAt: now },
          update: data,
        });
      })
    );
  }
  async withdraw(
    guildId: string,
    eventId: string,
    userId: string,
    expected?: { signupId: string; updatedAt: Date }
  ) {
    return this.transaction(async (tx) => {
      const event = await this.lock(tx, guildId, eventId);
      if (!["OPEN", "CLOSED"].includes(event.state))
        throw new EventRequestError("This event is not active.");
      const signup = await tx.eventSignup.findUnique({
        where: { eventId_discordUserId: { eventId, discordUserId: userId } },
      });
      if (!signup || signup.status === "WITHDRAWN")
        throw new EventRequestError("You do not have an active sign-up.");
      if (expected) {
        const current = await tx.eventGuildState.findUnique({
          where: { guildId },
        });
        if (
          current?.currentEventId !== eventId ||
          signup.id !== expected.signupId ||
          signup.updatedAt.getTime() !== expected.updatedAt.getTime()
        )
          throw new EventRequestError(
            "Your application changed. Reopen it before withdrawing."
          );
      }
      const wasConfirmed = signup.status === "CONFIRMED";
      // Capture the assignment under the same revision lock before removing it.
      const membership = await tx.eventTeamMembership.findUnique({
        where: { eventId_signupId: { eventId, signupId: signup.id } },
        include: {
          team: {
            select: {
              eventId: true,
              discordTextChannelId: true,
              deletedAt: true,
            },
          },
        },
      });
      const withdrawnTeam =
        membership?.team?.eventId === eventId && !membership.team.deletedAt
          ? membership.team.discordTextChannelId
          : null;
      await withdrawFromEventDraftLocked(tx, event, signup.id);
      const result = await tx.eventSignup.update({
        where: { id: signup.id },
        data: {
          status: "WITHDRAWN",
          withdrawnAt: new Date(),
          roleSyncPending: true,
          roleSyncToken: randomUUID(),
          promotionPending: false,
        },
      });
      await this.promote(tx, event, wasConfirmed ? 1 : 0);
      return { ...result, withdrawnTeam };
    });
  }
  async reconcile(guildId: string) {
    const state = await this.db.eventGuildState.findUnique({
      where: { guildId },
      select: { currentEventId: true },
    });
    if (!state?.currentEventId) return;
    const event = await this.db.standaloneEvent.findFirst({
      where: { id: state.currentEventId, guildId },
      select: { id: true, state: true, capacity: true, signupDeadline: true },
    });
    if (!event) throw new EventRequestError("Event not found in this server.");
    if (!["OPEN", "CLOSED"].includes(event.state)) return;
    if (
      effectiveEventCapacity(event.capacity) === null &&
      !promotionLimit(event, 0)
    )
      return;

    // A read-only preflight avoids incrementing the event revision on every
    // idle tick. Eligibility is recalculated under the existing lock below.
    const reserve = await this.db.eventSignup.findFirst({
      where: { eventId: event.id, status: "RESERVE" },
      select: { id: true },
    });
    if (!reserve) return;
    if (effectiveEventCapacity(event.capacity) !== null) {
      const confirmed = await this.db.eventSignup.count({
        where: { eventId: event.id, status: "CONFIRMED" },
      });
      if (!promotionLimit(event, confirmed)) return;
    }
    await this.transaction(async (tx) => {
      const locked = await this.lock(tx, guildId, event.id);
      await this.promote(tx, locked);
    });
  }
  async pendingRoles(guildId: string) {
    return this.db.eventSignup.findMany({
      where: { roleSyncPending: true, event: { guildId } },
      include: { event: true },
    });
  }
}
export const eventService = new EventService();
