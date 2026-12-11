/** Increment when the applicant-facing publication notice changes. */
export const EVENT_DRAFT_DISCLOSURE_VERSION = 1;

export const EVENT_DRAFT_DISCLOSURE_NOTICE =
  "Organisers may select answers from this form to display alongside your Minecraft name during public event team picking. These selected answers may be visible to everyone with access to the team-picking channel.";

/** Fail closed for absent, legacy or unknown versions. */
export function hasCurrentEventDraftDisclosure(signup: {
  draftDisclosureVersion?: number | null;
}): boolean {
  return signup.draftDisclosureVersion === EVENT_DRAFT_DISCLOSURE_VERSION;
}
