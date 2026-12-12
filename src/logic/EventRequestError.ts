/** Only deliberately authored event errors may be shared in Discord. */
export class EventRequestError extends Error {}

export class EventUsernameRequired extends EventRequestError {
  constructor() {
    super(
      "No Minecraft account linked yet. Use /sign up with minecraft-username to link your IGN and continue."
    );
  }
}

export function eventRequestMessage(error: unknown): string {
  if (error instanceof EventRequestError) return error.message;
  console.error("[events] Unexpected request failure", error);
  return "Something went wrong while processing the event request. Please try again or ask an organiser to check the bot logs.";
}
