/** Standalone event rules; deliberately independent of game and season state. */
export type EventLifecycle = "DRAFT" | "OPEN" | "CLOSED" | "FINISHED";
export type EventSignupStatus = "CONFIRMED" | "RESERVE" | "WITHDRAWN";

export interface EventAdmissionPolicy {
  state: EventLifecycle;
  capacity: number | null;
  signupDeadline: Date | null;
}

/** Both legacy zero/missing values and null represent unlimited capacity. */
export function effectiveEventCapacity(
  capacity: number | null | undefined
): number | null {
  return capacity == null || capacity === 0 ? null : capacity;
}

export function regularEventSignupOpen(
  event: EventAdmissionPolicy,
  confirmedCount: number,
  now: Date
): boolean {
  const capacity = effectiveEventCapacity(event.capacity);
  return (
    event.state === "OPEN" &&
    (!event.signupDeadline || now < event.signupDeadline) &&
    (capacity === null || confirmedCount < capacity)
  );
}

export function eventAdmissionStatus(
  event: EventAdmissionPolicy,
  confirmedCount: number,
  now: Date
): Exclude<EventSignupStatus, "WITHDRAWN"> {
  if (event.state === "DRAFT" || event.state === "FINISHED") {
    throw new Error("This event is not accepting applications.");
  }
  return regularEventSignupOpen(event, confirmedCount, now)
    ? "CONFIRMED"
    : "RESERVE";
}

export interface EventReserve {
  id: string;
  queuedAt: Date;
}

/** Existing reserves take priority over any newly submitted application. */
export function eventReservePromotions(
  event: EventAdmissionPolicy,
  confirmedCount: number,
  reserves: readonly EventReserve[],
  now = new Date(),
  withdrawalPlaces = 0
): string[] {
  if (event.state === "DRAFT" || event.state === "FINISHED") return [];
  const capacity = effectiveEventCapacity(event.capacity);
  const places =
    capacity === null
      ? regularEventSignupOpen(event, confirmedCount, now)
        ? reserves.length
        : withdrawalPlaces
      : Math.max(0, capacity - confirmedCount);
  return [...reserves]
    .sort(
      (a, b) =>
        a.queuedAt.getTime() - b.queuedAt.getTime() || a.id.localeCompare(b.id)
    )
    .slice(0, places)
    .map((reserve) => reserve.id);
}
