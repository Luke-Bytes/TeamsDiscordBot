import "./discordGuard";
import { prismaClient } from "../../src/database/prismaClient";
import { GameInstance } from "../../src/database/GameInstance";
import { gameFeed } from "../../src/logic/gameFeed/GameFeed";
import { discordGameJourney, type LiveCase } from "./discordGameJourney";
import { discordPresentationJourney } from "./discordPresentationJourney";
import { discordLifecycleJourney } from "./discordLifecycleJourney";
import {
  connectDiscord,
  DiscordResources,
  info,
  minimalClient,
} from "./discordResources";
import {
  acquireDiscordLock,
  DiscordTargetError,
  withDiscordCleanup,
} from "./discordSafety";
import { discordErrorCode } from "../../src/util/DiscordFailures";
import { discordGroups } from "./discordGroups";
import { discordPresentationFixture } from "./discordPresentationFixture";
import { discordMorePresentation } from "./discordMorePresentation";
import { discordApplicationJourney } from "./discordApplicationJourney";

const group = process.env.TEAMS_IT_DISCORD_GROUP;
if (!group || !Object.prototype.hasOwnProperty.call(discordGroups, group))
  throw new Error("Invalid Discord worker group");
const expectedCases = discordGroups[group as keyof typeof discordGroups];
async function main() {
  const client = minimalClient();
  let stopped = false;
  let releaseLock: (() => void) | undefined;
  let passed = 0;
  let attempted = 0;
  const stop = () => {
    stopped = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const run: LiveCase = async (name, work) => {
    if (stopped) throw new Error("Interrupted");
    attempted++;
    info("Running " + name);
    try {
      await work();
      if (stopped) throw new Error("Interrupted");
      passed++;
      console.log("IT PASS " + name);
    } catch (error) {
      const code = discordErrorCode(error);
      const detail = code === undefined ? "" : " Discord code " + code;
      const location =
        error instanceof Error
          ? error.stack?.match(
              /(discord(?:GameJourney|PresentationJourney|MorePresentation|PresentationFixture|ApplicationJourney|LifecycleJourney|Resources|Safety|Worker)\.ts):\d+:\d+/
            )?.[0]
          : undefined;
      console.log(
        "IT FAIL " + name + detail + (location ? " at " + location : "")
      );
      throw error;
    }
  };
  try {
    const guild = await connectDiscord(client);
    const [channels, roles] = await Promise.all([
      guild.channels.fetch(),
      guild.roles.fetch(),
    ]);
    const resources = new DiscordResources(
      guild,
      [...channels.keys(), ...roles.keys()],
      () => stopped
    );
    await prismaClient.$connect();
    releaseLock = acquireDiscordLock(
      guild.id,
      client.user!.id,
      resources.ledger.run
    );
    info("Discord run " + resources.ledger.run);
    console.log("IT READY real Prisma worker");
    await withDiscordCleanup(
      async () => {
        const prepare: LiveCase = async (name, work) => {
          if (stopped) throw new Error("Interrupted");
          info("Preparing " + name);
          await work();
        };
        if (group === "core") {
          await discordGameJourney(resources, run);
        } else if (group === "lifecycle") {
          const { event, text } = await discordGameJourney(
            resources,
            prepare,
            true
          );
          await discordLifecycleJourney(resources, event, text, run);
        } else if (group === "presentation") {
          const { event, text, categoryId } =
            await discordPresentationFixture(resources);
          await discordPresentationJourney(
            resources,
            event,
            text,
            categoryId,
            run
          );
          await discordMorePresentation(resources, text, run);
        } else if (group === "applications") {
          const { event, text } = await discordPresentationFixture(
            resources,
            true
          );
          await discordApplicationJourney(resources, event, text, run);
        }
        if (attempted !== expectedCases || stopped)
          throw new Error("Incomplete or interrupted Discord cases");
      },
      async () => {
        gameFeed.removeAllFeedMessages();
        const failures = await resources.cleanup();
        if (!failures.length) {
          releaseLock?.();
          releaseLock = undefined;
        } else {
          info("Run lock retained for safe ownership inspection");
        }
        return failures;
      }
    );
  } catch (error) {
    // Application and REST errors may include request or database details.
    // Only fixed labels and numeric API error codes leave this process.
    const code = discordErrorCode(error);
    if (error instanceof DiscordTargetError) info(error.message);
    console.log(
      "IT FAIL Discord run setup execution or cleanup" +
        (code === undefined ? "" : " Discord code " + code)
    );
    process.exitCode = 1;
  } finally {
    gameFeed.removeAllFeedMessages();
    GameInstance.getInstance().reset();
    // Lock is deliberately retained if we could not verify Discord cleanup.
    client.destroy();
    await prismaClient.$disconnect();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
  console.log("IT TOTAL " + passed + "/" + expectedCases + " passed");
  if (passed !== expectedCases || stopped) process.exitCode = 1;
}

void main().catch(() => {
  console.log("IT FAIL Discord worker shutdown");
  process.exitCode = 1;
});
