import { prismaClient } from "../../src/database/prismaClient";
import { recordTestFailure } from "./test";

// Conversational Navi tests without an identity fixture previously exercised
// an unavailable database through an actual connection timeout. Model that
// same failure locally, not a successful "unlinked" response.
// All other player lookups require an explicit fixture.
prismaClient.player.findUnique = ((args: {
  where?: { discordSnowflake?: string };
  select?: Record<string, unknown>;
}) => {
  const error = new Error("Unmocked offline player lookup");
  if (
    typeof args?.where?.discordSnowflake !== "string" ||
    args?.select?.latestIGN !== true ||
    Object.keys(args.select).length !== 1
  ) {
    recordTestFailure(error);
  }
  return Promise.reject(error);
}) as typeof prismaClient.player.findUnique;
