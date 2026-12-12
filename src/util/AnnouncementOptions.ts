import { AnniClass, AnniMap } from "@prisma/client";
import { parseDate } from "chrono-node";

export function parseAnnouncementTime(
  input: string,
  now = new Date()
): Date | null {
  // Preserve explicit timezone offsets, including ISO input, while matching
  // ordinary announcements for natural-language input in the bot timezone.
  const value = input.trim();
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  }
  const date = parseDate(value, now, { forwardDate: true });
  if (date) date.setSeconds(0, 0);
  return date;
}

export function announcementMapChoices(query: string, includeRandom = true) {
  const entries = [
    ...(includeRandom ? ["random"] : []),
    ...Object.values(AnniMap).map((map) => map.toLowerCase()),
  ];
  return entries
    .filter((entry) => entry.includes(query.trim().toLowerCase()))
    .slice(0, 25)
    .map((entry) => ({
      name: entry.charAt(0).toUpperCase() + entry.slice(1),
      value: entry,
    }));
}

export function announcementClassChoices(query: string) {
  const parts = query.split(",");
  const search = parts.pop()!.trim().toLowerCase();
  const previous = parts.map((part) => part.trim().toUpperCase());
  const entries = previous.length
    ? Object.values(AnniClass)
    : ["none", ...Object.values(AnniClass)];
  return entries
    .filter(
      (entry) =>
        entry.toLowerCase().includes(search) && !previous.includes(entry)
    )
    .map((entry) => [...previous, entry].join(", "))
    .filter((entry) => entry.length <= 100)
    .slice(0, 25)
    .map((entry) => ({ name: entry, value: entry }));
}

export function parseAnnouncementClasses(input: string): AnniClass[] | null {
  if (input.trim().toLowerCase() === "none") return [];
  const classes = input
    .toUpperCase()
    .split(",")
    .map((part) => part.trim());
  if (
    classes.some(
      (name) => !(Object.values(AnniClass) as string[]).includes(name)
    )
  )
    return null;
  return [...new Set(classes)] as AnniClass[];
}
