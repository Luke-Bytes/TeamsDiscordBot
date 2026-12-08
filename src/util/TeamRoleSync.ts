import type { GuildMember } from "discord.js";
import { DiscordUtil } from "./DiscordUtil";

export type RoleSyncCounts = { changed: number; avoided: number };

/** Only mutate bot-managed roles, never replace the full member role array. */
export async function syncTeamRole(
  member: GuildMember,
  correctRole: string,
  wrongRole: string,
  counts: RoleSyncCounts,
  captain?: { role: string; enabled: boolean }
): Promise<void> {
  const reconcile = async (role: string, enabled: boolean) => {
    if (member.roles.cache.has(role) === enabled) {
      counts.avoided++;
      return;
    }
    if (enabled) await DiscordUtil.assignRole(member, role);
    else await DiscordUtil.removeRole(member, role);
    counts.changed++;
  };
  await reconcile(wrongRole, false);
  await reconcile(correctRole, true);
  if (captain) await reconcile(captain.role, captain.enabled);
}
