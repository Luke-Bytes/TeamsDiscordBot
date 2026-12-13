import { test } from "../framework/test";
import { assert } from "../framework/assert";
import IgnsCommand from "../../src/commands/IgnsCommand";
import { createChatInputInteraction } from "../framework/mocks";
import { PrismaUtils } from "../../src/util/PrismaUtils";

test("/igns lists all minecraft accounts for self in reverse order with escaped names", async () => {
  const cmd = new IgnsCommand();
  const origFind = (PrismaUtils as any).findPlayer;
  try {
    (PrismaUtils as any).findPlayer = async (id: string) => {
      assert(id === "U1", "Defaults to the caller identity");
      return {
        discordSnowflake: "U1",
        latestIGN: "ThirdIGN",
        minecraftAccounts: ["Name_One", "SecondIGN", "ThirdIGN"],
      };
    };
    const i = createChatInputInteraction("U1", { strings: {} });
    await cmd.execute(i as any);
    const reply = i.replies.find((r: any) => r.type === "editReply");
    assert(!!reply && reply.payload?.embeds, "Responds with embed");
    const fields = reply.payload.embeds[0]?.data?.fields ?? [];
    const accountsField = fields.find((f: any) => /Accounts/i.test(f.name));
    const val = String(accountsField?.value || "");
    assert(
      val === "1. ThirdIGN\n2. SecondIGN\n3. Name\\_One",
      "Lists accounts while formatting safely"
    );
  } finally {
    (PrismaUtils as any).findPlayer = origFind;
  }
});
