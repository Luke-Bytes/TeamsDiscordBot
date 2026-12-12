import { EventRequestError } from "./EventRequestError";
import type { prismaClient } from "../database/prismaClient";

export type EventDatabase = typeof prismaClient;
export type EventTransaction = Parameters<
  Parameters<EventDatabase["$transaction"]>[0]
>[0];

/** Retry the entire transaction, never external side effects. */
export async function eventTransaction<T>(
  db: EventDatabase,
  operation: (tx: EventTransaction) => Promise<T>,
  maxRetries = 4
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(operation);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (
        attempt >= maxRetries ||
        !["P2034", "P2002", "EVENT_CONFLICT"].includes(code ?? "")
      )
        throw error;
      // Remote transactions can overlap across several network round trips.
      // Back off with jitter rather than exhausting retries against one writer.
      const backoff =
        Math.min(400, 25 * 2 ** attempt) + Math.floor(Math.random() * 25);
      await new Promise<void>((resolve) => setTimeout(resolve, backoff));
    }
  }
}

/** All authoritative writes for an event serialize on its revision. */
export async function lockEvent(
  tx: EventTransaction,
  guildId: string,
  eventId: string
) {
  const event = await tx.standaloneEvent.findFirst({
    where: { id: eventId, guildId },
  });
  if (!event) throw new EventRequestError("Event not found in this server.");
  const result = await tx.standaloneEvent.updateMany({
    where: { id: event.id, revision: event.revision },
    data: { revision: { increment: 1 } },
  });
  if (result.count !== 1)
    throw Object.assign(new Error("Event changed; retry."), {
      code: "EVENT_CONFLICT",
    });
  return event;
}
