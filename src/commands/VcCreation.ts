export function normalizeVcName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/['"]/g, "")
    .replace(/[^a-z0-9 -]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function vcCreationError(
  name: string,
  limit: number | null,
  autoLock: number | null
): string | undefined {
  if (!name) return "Use a channel name with at least one letter or number.";
  if (name.length > 100)
    return "Channel names must be 100 characters or fewer.";
  if (limit !== null && (!Number.isInteger(limit) || limit < 0 || limit > 99))
    return "Enter a whole user limit from 0 to 99 (0 means unlimited).";
  if (
    autoLock !== null &&
    (!Number.isInteger(autoLock) || autoLock < 1 || autoLock > 720)
  )
    return "Enter a whole auto-lock time from 1 to 720 minutes, or leave it blank.";
}
