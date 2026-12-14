import { prismaClient as db } from "../../src/database/prismaClient";
import { GameInstance } from "../../src/database/GameInstance";
import { SeasonType } from "@prisma/client";

export { db };
export class CheckFailure extends Error {}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw new CheckFailure(message);
}
export function equal(actual: unknown, expected: unknown, message: string) {
  check(JSON.stringify(actual) === JSON.stringify(expected), message);
}
export async function rejects(work: Promise<unknown>, reason?: RegExp) {
  try {
    await work;
  } catch (error) {
    check(
      !reason || reason.test(String((error as Error).message)),
      "Unexpected rejection reason"
    );
    return;
  }
  throw new CheckFailure("Expected rejection");
}
export const cases: {
  name: string;
  run: () => Promise<void>;
  eventTeam?: true;
  identityMaintenance?: true;
}[] = [];
export function test(name: string, run: () => Promise<void>) {
  cases.push({ name, run });
}
export function identityMaintenanceTest(
  name: string,
  run: () => Promise<void>
) {
  cases.push({ name, run, identityMaintenance: true });
}
export function eventTeamTest(name: string, run: () => Promise<void>) {
  cases.push({ name, run, eventTeam: true });
}
export async function season(number: number, type: SeasonType = "RANKED") {
  GameInstance.getInstance().reset();
  await db.season.updateMany({
    where: { isActive: true },
    data: { isActive: false },
  });
  return db.season.create({
    data: { number, type, startDate: new Date("2026-01-01") },
  });
}
export const uuid = (n: number) => n.toString(16).padStart(32, "0");
export async function player(n: number, linked = true) {
  if (linked) defaultProfiles.set(uuid(n), "Player" + n);
  return db.player.create({
    data: {
      discordSnowflake: String(100000000000000000n + BigInt(n)),
      minecraftAccounts: linked ? ["Player" + n] : [],
      ...(linked
        ? { primaryMinecraftAccount: uuid(n), latestIGN: "Player" + n }
        : {}),
    },
  });
}
const fallbackFetch = globalThis.fetch;
const defaultProfiles = new Map<string, string>();
const profiles = new Map<string, string>();
function installMinecraftMock(names: Map<string, string>) {
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const key = decodeURIComponent(url.pathname.split("/").pop() ?? "");
    if (
      url.hostname === "api.mojang.com" &&
      url.pathname.startsWith("/users/profiles/minecraft/")
    ) {
      const id = [...names].find(
        ([, name]) => name.toLowerCase() === key.toLowerCase()
      )?.[0];
      return id ? Response.json({ id }) : new Response(null, { status: 404 });
    }
    if (
      url.hostname === "sessionserver.mojang.com" &&
      url.pathname.startsWith("/session/minecraft/profile/")
    ) {
      const name = names.get(key.toLowerCase());
      return name
        ? Response.json({ id: key.toLowerCase(), name })
        : new Response(null, { status: 404 });
    }
    if (url.hostname === "api.gapple.pw")
      return new Response(null, { status: 503 });
    return fallbackFetch(input, init);
  };
}
export function mockMinecraft(entries: [number, string][]) {
  profiles.clear();
  for (const [n, name] of entries) profiles.set(uuid(n), name);
  installMinecraftMock(profiles);
}
export function restoreMinecraft() {
  profiles.clear();
  installMinecraftMock(defaultProfiles);
}
installMinecraftMock(defaultProfiles);
export function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
