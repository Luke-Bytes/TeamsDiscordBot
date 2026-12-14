import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  MessageFlags,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from "discord.js";
import { AnniClass, Team } from "@prisma/client";
import { Channels } from "../Channels";
import { GameInstance } from "../database/GameInstance";
import { fetchGuildMember } from "../util/DiscordFailures";
import { parseInteractionId } from "../util/InteractionRoutes";
import { OwnedInteractionSessions } from "../util/OwnedInteractionSessions";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { prettifyName } from "../util/Utils";

export const CLASS_BAN_NAMESPACE = "ux:fwban:" as const;
export const CLASS_BAN_OPEN = CLASS_BAN_NAMESPACE + "open:";
export const CLASS_BAN_SELECT = [
  CLASS_BAN_NAMESPACE + "choose-first:",
  CLASS_BAN_NAMESPACE + "choose-second:",
  CLASS_BAN_NAMESPACE + "choose-third:",
];
const STALE =
  "This class-ban editor is no longer available. Open the latest class-ban reminder or use /class ban.";

type BanTarget = {
  gameToken: string;
  team: Team;
  count: number;
};

const sessions = new OwnedInteractionSessions<BanTarget>();
const coreClasses = [
  AnniClass.ENCHANTER,
  AnniClass.DASHER,
  AnniClass.FARMER,
  AnniClass.MINER,
  AnniClass.RIFTWALKER,
  AnniClass.TRANSPORTER,
] as readonly AnniClass[];

export function captainBanTeam(game: GameInstance, userId: string) {
  return ([Team.RED, Team.BLUE] as const).find(
    (team) => game.getCaptainOfTeam(team)?.discordSnowflake === userId
  );
}

export function captainBanWindowOpen(game: GameInstance, userId: string) {
  return (
    game.announced &&
    !game.isRestarting &&
    !game.isFinished &&
    !game.areClassBansAnnounced() &&
    game.getClassBanLimit() > 0 &&
    game.getTotalCaptainBans() < game.getClassBanLimit() &&
    !game.isCaptainBanLocked(userId) &&
    !game.hasCaptainReachedBanLimit(userId) &&
    (!game.startTime || Date.now() < game.startTime.getTime())
  );
}

export function modifierProtectedClass(game: GameInstance, cls: AnniClass) {
  const categories = new Set(
    (game.settings.modifiers ?? []).map((m) => m.category)
  );
  if (cls === AnniClass.SWAPPER && categories.has("Swapper")) return "Swapper";
  if (
    cls === AnniClass.TRANSPORTER &&
    categories.has("TP Enabled - Skying Banned")
  )
    return "TP Enabled - Skying Banned";
}

export function opponentCoreClasses(game: GameInstance) {
  return game.classBanMode === "opponentOnly" ? coreClasses : [];
}

export function captainBanRow(game: GameInstance, userId: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${CLASS_BAN_OPEN}${game.getLifecycleToken()}:${userId}`)
      .setLabel("Choose Class Ban")
      .setStyle(ButtonStyle.Primary)
  );
}

function owner(interaction: ButtonInteraction | StringSelectMenuInteraction) {
  if (
    !interaction.guildId ||
    interaction.guildId !== Channels.gameFeed?.guild?.id
  )
    return;
  return {
    userId: interaction.user.id,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
  };
}

export async function openCaptainBanMenu(interaction: ButtonInteraction) {
  const game = GameInstance.getInstance();
  const target = owner(interaction);
  const gameToken = game.getLifecycleToken();
  if (
    !target ||
    !interaction.guild ||
    interaction.customId !== `${CLASS_BAN_OPEN}${gameToken}:${target.userId}`
  ) {
    await interaction.reply({ content: STALE, flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const member = await fetchGuildMember(interaction.guild, target.userId).catch(
    () => null
  );
  const team = captainBanTeam(game, target.userId);
  if (
    gameToken !== game.getLifecycleToken() ||
    !team ||
    !PermissionsUtil.hasRole(member ?? undefined, "captainRole") ||
    !captainBanWindowOpen(game, target.userId)
  ) {
    await interaction.editReply(STALE);
    return;
  }
  // Do not filter on private captain choices: the presence/absence of an
  // option must never reveal the opponent's unannounced ban.
  const choices = Object.values(AnniClass)
    .filter(
      (cls) =>
        !game.settings.organiserBannedClasses?.includes(cls) &&
        !modifierProtectedClass(game, cls) &&
        !opponentCoreClasses(game).includes(cls)
    )
    .sort((a, b) => a.localeCompare(b));
  if (!choices.length || choices.length > CLASS_BAN_SELECT.length * 25) {
    await interaction.editReply(
      "No available class choices. Check the game settings or use /class ban."
    );
    return;
  }
  const count = game.getCaptainBanCount(target.userId);
  const token = sessions.create(target, { gameToken, team, count });
  const rows = [];
  for (let i = 0; i < choices.length; i += 25) {
    rows.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(CLASS_BAN_SELECT[i / 25] + token)
          .setPlaceholder(
            `Choose a class (${i + 1}–${Math.min(i + 25, choices.length)})`
          )
          .addOptions(
            choices
              .slice(i, i + 25)
              .map((cls) => ({ label: prettifyName(cls), value: cls }))
          )
      )
    );
  }
  await interaction.editReply({
    content: `Class bans remaining: ${game.getPerCaptainBanLimit() - count}. Selecting a class records one ban.`,
    components: rows,
    allowedMentions: { parse: [] },
  });
}

export function consumeCaptainBanSelection(
  interaction: StringSelectMenuInteraction
) {
  const target = owner(interaction);
  const parsed = parseInteractionId(interaction.customId, CLASS_BAN_NAMESPACE);
  if (
    !target ||
    !parsed ||
    !CLASS_BAN_SELECT.includes(CLASS_BAN_NAMESPACE + parsed.action + ":") ||
    interaction.values.length !== 1
  )
    return;
  return sessions.consume(parsed.token, target);
}

export function isCurrentCaptainBanTarget(
  game: GameInstance,
  userId: string,
  target: BanTarget
) {
  return (
    target.gameToken === game.getLifecycleToken() &&
    captainBanTeam(game, userId) === target.team &&
    game.getCaptainBanCount(userId) === target.count
  );
}
