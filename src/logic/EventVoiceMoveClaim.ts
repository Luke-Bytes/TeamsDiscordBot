import { EventRequestError } from "./EventRequestError";

type VoiceClaim = () => void;
type GuildVoiceClaim = { eventId?: string; release: VoiceClaim };
const movingGuilds = new Map<string, GuildVoiceClaim>();
const editingEvents = new Map<string, Map<string, number>>();

/** One guild-level Discord voice/room side-effect operation at a time. Match
 * state writes may proceed for independent events, but not for its target. */
export function claimEventVoiceMove(
  guildId: string,
  eventId?: string
): VoiceClaim {
  const edits = editingEvents.get(guildId);
  if (
    movingGuilds.has(guildId) ||
    (eventId ? edits?.has(eventId) : edits?.size)
  )
    throw new EventRequestError(
      "An event voice, room or roster operation is already running. Retry when it finishes."
    );
  const release = () => {
    if (movingGuilds.get(guildId)?.release === release)
      movingGuilds.delete(guildId);
  };
  movingGuilds.set(guildId, { eventId, release });
  return release;
}

export function requireEventVoiceClaim(guildId: string, claim: VoiceClaim) {
  if (movingGuilds.get(guildId)?.release !== claim)
    throw new EventRequestError(
      "The event voice operation no longer owns its claim."
    );
}

/** Admission for state changes that invalidate an active voice transfer.
 * The existing event transaction remains the authoritative writer lock. */
export async function withEventVoiceMutation<T>(
  guildId: string,
  eventId: string,
  work: () => Promise<T>
): Promise<T> {
  const claim = movingGuilds.get(guildId);
  if (claim && (!claim.eventId || claim.eventId === eventId))
    throw new EventRequestError(
      "A voice or room operation is running for this event. Retry the roster or match change afterwards."
    );
  const edits = editingEvents.get(guildId) ?? new Map<string, number>();
  editingEvents.set(guildId, edits);
  edits.set(eventId, (edits.get(eventId) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const remaining = (edits.get(eventId) ?? 1) - 1;
    if (remaining) edits.set(eventId, remaining);
    else edits.delete(eventId);
    if (!edits.size) editingEvents.delete(guildId);
  }
}
