import { CurrentGameManager } from "./CurrentGameManager";
import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  Client,
  Message,
  MessageCreateOptions,
  User,
} from "discord.js";
import { DiscordUtil } from "../util/DiscordUtil";
import { MessageSafetyUtil } from "../util/MessageSafetyUtil";
import { GameInstance } from "../database/GameInstance";
import { escapeText, prettifyName } from "../util/Utils";
import { buildTeamPlanRecord } from "../util/PlanUtil";
import { AnniClass, Team } from "@prisma/client";

type TeamKey = "RED" | "BLUE";

export type PlanMember = { id: string; ign: string };

type PlanSession = {
  captainId: string;
  team: TeamKey;
  members: PlanMember[];
  stage:
    | "awaitMessage"
    | "awaitConfirm"
    | "awaitLateMessage"
    | "awaitLateConfirm"
    | "sending"
    | "idle";
  lastContent?: string;
  previewId?: string;
  pendingLateMembers: Set<string>;
  latePromptMessage?: Message;
  lateTemplateMessage?: Message;
  debugDeliveryHook?: (memberId: string, content: string) => void;
};

type StartSessionParams = {
  client: Client;
  captainId: string;
  team: TeamKey;
  teamList: string;
  members: PlanMember[];
};

export default class CaptainPlanDMManager {
  public static instance?: CaptainPlanDMManager;
  private static readonly instances = new Set<CaptainPlanDMManager>();

  private sessions = new Map<string, PlanSession>();
  private confirmedTeamPlans = new Map<TeamKey, string>();

  private buttonIdSet = new Set<string>();
  private debugHooks = new Map<
    string,
    (memberId: string, content: string) => void
  >();
  private deliveryLog = new Map<string, number>();
  private transport?: (
    memberId: string,
    content: string
  ) => Promise<boolean> | boolean;

  constructor() {
    CaptainPlanDMManager.instance = this;
    CaptainPlanDMManager.instances.add(this);
  }

  public get buttonIds(): string[] {
    return [...this.buttonIdSet];
  }

  public resetAllSessions(): void {
    this.sessions.clear();
    this.confirmedTeamPlans.clear();
    this.buttonIdSet.clear();
    this.deliveryLog.clear();
  }

  public static resetAllInstances(): void {
    for (const manager of CaptainPlanDMManager.instances) {
      manager.resetAllSessions();
    }
  }

  public getDeliveryCount(memberId: string): number {
    return this.deliveryLog.get(memberId) ?? 0;
  }

  // Test helper: sends to all current members using the configured transport.
  public async __testSendAll(
    captainId: string
  ): Promise<{ failed: string[]; sentCount: number }> {
    const session = this.sessions.get(captainId);
    if (!session) throw new Error("No session");
    session.lastContent = session.lastContent ?? "";
    const result = await this.sendPlanToMembers({
      captainId,
      members: session.members.map((m) => m.id),
      content: session.lastContent,
      client: {} as Client,
    });
    this.confirmedTeamPlans.set(session.team, session.lastContent);
    return result;
  }

  // Test helper: sends to pending late members only.
  public async __testSendLate(
    captainId: string
  ): Promise<{ failed: string[]; sentCount: number }> {
    const session = this.sessions.get(captainId);
    if (!session) throw new Error("No session");
    session.lastContent = session.lastContent ?? "";
    const targetIds = session.members
      .filter((m) => session.pendingLateMembers.has(m.id))
      .map((m) => m.id);
    return this.sendPlanToMembers({
      captainId,
      members: targetIds,
      content: session.lastContent,
      client: {} as Client,
    });
  }

  public setDebugDeliveryHook(
    captainId: string,
    hook: (memberId: string, content: string) => void
  ): void {
    this.debugHooks.set(captainId, hook);
    const session = this.sessions.get(captainId);
    if (session) {
      session.debugDeliveryHook = hook;
    }
  }

  public setTransport(
    transport: (memberId: string, content: string) => Promise<boolean> | boolean
  ): void {
    this.transport = transport;
  }

  private addButtonsFor(captainId: string, mode: "initial" | "late") {
    this.removeButtonsFor(captainId);
    const previewId = randomUUID();
    const session = this.sessions.get(captainId)!;
    session.previewId = previewId;
    const actions =
      mode === "initial"
        ? ["plan-confirm", "plan-resend"]
        : ["plan-confirm-all", "plan-confirm-new", "plan-resend"];
    for (const action of actions)
      this.buttonIdSet.add(`${action}:${captainId}:${previewId}`);
    return previewId;
  }

  private removeButtonsFor(captainId: string) {
    for (const id of this.buttonIdSet) {
      if (id.split(":")[1] === captainId) this.buttonIdSet.delete(id);
    }
  }

  public async replaceCaptainDuringPlay(
    client: Client,
    team: TeamKey,
    previousId: string | undefined,
    captainId: string
  ): Promise<void> {
    if (previousId === captainId) return;
    if (previousId) {
      this.sessions.delete(previousId);
      this.removeButtonsFor(previousId);
    }
    const members = CurrentGameManager.getCurrentGame()
      .getPlayersOfTeam(team)
      .map((p) => ({
        id: p.discordSnowflake,
        ign: p.ignUsed ?? p.latestIGN ?? "Unknown",
      }));
    try {
      await this.startForCaptain({
        client,
        captainId,
        team,
        members,
        teamList: this.formatTeamList(members),
      });
    } catch (error) {
      // The captain and roles are already committed. Notification failure must
      // never report that assignment failed or invite repeating the mutation.
      console.warn(
        "Captain changed, but the replacement plan DM could not be sent",
        error
      );
    }
  }

  public async startForCaptain({
    client,
    captainId,
    team,
    teamList,
    members,
  }: StartSessionParams): Promise<void> {
    const dedupedMembers = this.mergeMembers([], members);
    this.removeButtonsFor(captainId);
    this.sessions.set(captainId, {
      captainId,
      team,
      members: dedupedMembers,
      stage: "awaitMessage",
      pendingLateMembers: new Set(),
      debugDeliveryHook: this.debugHooks.get(captainId),
    });

    const template = this.buildTemplate(teamList);
    const context = this.getGameContextText();
    const intro = `Hi ${team} Captain! Copy the entire next message, paste it into this DM and fill in your team's plan. I will then forward it to your team members.

`;
    const instructions =
      "When you reply, I'll show a preview and ask you to confirm before sending to your team.";

    const user = await client.users
      .fetch(captainId)
      .catch(() => null as User | null);

    if (user) {
      const sent = await this.safeSend(user, {
        content: `${intro}${context}\n\n${instructions}`,
      });
      if (sent && (await this.safeSend(user, { content: template }))) return;
    }

    console.warn(
      `event=captain.plan_dm outcome=failed captain=${captainId} team=${team}`
    );
    const channelKey = team === "RED" ? "redTeamChat" : "blueTeamChat";
    await DiscordUtil.sendMessage(
      channelKey,
      `**FAILED** to DM <@${captainId}> to collect the game plan. Please enable DMs from server members.`
    );
  }

  public hasPendingSession(userId: string): boolean {
    const session = this.sessions.get(userId);
    return Boolean(
      session &&
        (session.stage === "awaitMessage" ||
          session.stage === "awaitLateMessage")
    );
  }

  public async handleDM(message: Message): Promise<boolean> {
    if (message.author.bot || message.guild) return false;

    const captainId = message.author.id;
    const session = this.sessions.get(captainId);
    if (
      !session ||
      (session.stage !== "awaitMessage" && session.stage !== "awaitLateMessage")
    )
      return false;

    const trimmed = (message.content ?? "").trim();
    const hasAttachment = message.attachments.size > 0;

    const validation = MessageSafetyUtil.validateCaptainPlanMessage(
      trimmed,
      hasAttachment
    );

    if (!validation.valid) {
      await this.safeSend(message.author, {
        content: validation.feedback as string,
      });
      return true;
    }

    const previewContent = this.buildPlanDeliveryContent(message.content ?? "");
    const previewText = `Preview:\n\n${previewContent}\n\nSend to ${session.team} team members?`;
    if (previewText.length > 2000) {
      await this.safeSend(message.author, {
        content:
          "Please shorten your plan so the complete preview fits in one Discord message, then send it again.",
      });
      return true;
    }

    session.lastContent = message.content;
    const isLate = session.stage === "awaitLateMessage";
    session.stage = isLate ? "awaitLateConfirm" : "awaitConfirm";
    const previewId = this.addButtonsFor(
      captainId,
      isLate ? "late" : "initial"
    );

    const row = isLate
      ? new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`plan-confirm-new:${captainId}:${previewId}`)
            .setLabel("Send to new joiners only")
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(`plan-confirm-all:${captainId}:${previewId}`)
            .setLabel("Send to all team members")
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`plan-resend:${captainId}:${previewId}`)
            .setLabel("Let me send again")
            .setStyle(ButtonStyle.Secondary)
        )
      : new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`plan-confirm:${captainId}:${previewId}`)
            .setLabel("Confirm")
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`plan-resend:${captainId}:${previewId}`)
            .setLabel("Let me send again")
            .setStyle(ButtonStyle.Secondary)
        );

    const sent = await this.safeSend(message.author, {
      content: previewText,
      components: [row],
      allowedMentions: { parse: [] },
    });
    if (
      !sent &&
      this.sessions.get(captainId) === session &&
      session.previewId === previewId &&
      (session.stage === "awaitConfirm" || session.stage === "awaitLateConfirm")
    ) {
      // Delivery may have committed despite the lost acknowledgement. Retire
      // only this preview, never a newer session or an in-flight confirmation.
      this.removeButtonsFor(captainId);
      session.previewId = undefined;
      session.lastContent = undefined;
      session.stage = isLate ? "awaitLateMessage" : "awaitMessage";
      await this.safeSend(message.author, {
        content:
          "I couldn't confirm delivery of your preview. Please send your plan again for a fresh preview.",
      });
    }
    return true;
  }

  public async handleButtonPress(
    interaction: ButtonInteraction
  ): Promise<void> {
    const id = interaction.customId;
    const [, owner, previewId] = id.split(":");
    if (
      interaction.user.id !== owner ||
      !previewId ||
      this.sessions.get(owner)?.previewId !== previewId ||
      !this.buttonIdSet.has(id)
    ) {
      if (!interaction.deferred)
        await interaction.deferUpdate().catch(() => {});
      return;
    }

    if (id.startsWith("plan-confirm:")) {
      const captainId = id.split(":")[1];
      const session = this.sessions.get(captainId);
      if (!session || session.stage !== "awaitConfirm") {
        await interaction.deferUpdate().catch(() => {});
        return;
      }

      session.stage = "sending";
      if (!interaction.deferred)
        await interaction.deferUpdate().catch(() => {});

      const { failed, sentCount } = await this.sendPlanToMembers({
        captainId,
        content: session.lastContent ?? "",
        members: session.members.map((m) => m.id),
        client: interaction.client,
      });

      await interaction
        .editReply({
          content: `Your plan has been sent to ${sentCount} team members${
            failed.length
              ? ` Failed to DM ${failed.length} of your team members.`
              : ""
          }`,
          components: [],
        })
        .catch(() => {});

      this.confirmedTeamPlans.set(session.team, session.lastContent ?? "");
      const dmPlan = buildTeamPlanRecord(session.lastContent ?? "", "DM");
      if (dmPlan) {
        GameInstance.getInstance().setTeamPlan(session.team, dmPlan);
      }

      if (failed.length) {
        const channelKey =
          session.team === "RED" ? "redTeamChat" : "blueTeamChat";
        const mentions = failed.map((memberId) => `<@${memberId}>`).join(" ");
        await DiscordUtil.sendMessage(
          channelKey,
          `I couldn't DM the plan to: ${mentions} - Please enable DMs from server members.`
        );
      }

      session.stage = "idle";
      session.pendingLateMembers.clear();
      this.removeButtonsFor(captainId);
      return;
    }

    if (
      id.startsWith("plan-confirm-all:") ||
      id.startsWith("plan-confirm-new:")
    ) {
      const captainId = id.split(":")[1];
      const session = this.sessions.get(captainId);
      if (!session || session.stage !== "awaitLateConfirm") {
        await interaction.deferUpdate().catch(() => {});
        return;
      }

      session.stage = "sending";
      if (!interaction.deferred)
        await interaction.deferUpdate().catch(() => {});

      const targetIds = id.startsWith("plan-confirm-new:")
        ? session.members
            .filter((m) => session.pendingLateMembers.has(m.id))
            .map((m) => m.id)
        : session.members.map((m) => m.id);

      const { failed, sentCount } = await this.sendPlanToMembers({
        captainId,
        content: session.lastContent ?? "",
        members: targetIds,
        client: interaction.client,
      });

      await interaction
        .editReply({
          content: `Your updated plan has been sent to ${sentCount} team members${
            failed.length
              ? ` Failed to DM ${failed.length} of your team members.`
              : ""
          }`,
          components: [],
        })
        .catch(() => {});

      this.confirmedTeamPlans.set(session.team, session.lastContent ?? "");
      const dmPlan = buildTeamPlanRecord(session.lastContent ?? "", "DM");
      if (dmPlan) {
        GameInstance.getInstance().setTeamPlan(session.team, dmPlan);
      }

      if (failed.length) {
        const channelKey =
          session.team === "RED" ? "redTeamChat" : "blueTeamChat";
        const mentions = failed.map((memberId) => `<@${memberId}>`).join(" ");
        await DiscordUtil.sendMessage(
          channelKey,
          `I couldn't DM the plan to: ${mentions} - Please enable DMs from server members.`
        );
      }

      session.stage = "idle";
      session.pendingLateMembers.clear();
      this.removeButtonsFor(captainId);
      return;
    }

    if (id.startsWith("plan-resend:")) {
      const captainId = id.split(":")[1];
      const session = this.sessions.get(captainId);
      if (
        !session ||
        (session.stage !== "awaitConfirm" &&
          session.stage !== "awaitLateConfirm")
      ) {
        await interaction.deferUpdate().catch(() => {});
        return;
      }

      session.stage =
        session.stage === "awaitLateConfirm"
          ? "awaitLateMessage"
          : "awaitMessage";
      session.lastContent = undefined;
      this.removeButtonsFor(captainId);

      await interaction.update({
        content: "Okay! Send me your updated plan here again when ready.",
        components: [],
      });
      return;
    }
  }

  public async handleRosterUpdate(params: {
    captainId: string;
    team: TeamKey;
    members: PlanMember[];
    newJoiners: PlanMember[];
    client: Client;
  }): Promise<void> {
    const { captainId, team, members, newJoiners, client } = params;
    const session = this.sessions.get(captainId);
    if (!session || session.team !== team) return;

    const previousMembers = new Map(session.members.map((m) => [m.id, m.ign]));
    session.members = this.mergeMembers([], members);
    for (const pendingId of Array.from(session.pendingLateMembers)) {
      if (!session.members.find((m) => m.id === pendingId)) {
        session.pendingLateMembers.delete(pendingId);
      }
    }

    const trulyNew = newJoiners.filter(
      (m) =>
        !previousMembers.has(m.id) &&
        m.id !== captainId &&
        session.members.some((member) => member.id === m.id)
    );
    if (!trulyNew.length) {
      return;
    }

    const confirmedContent = this.confirmedTeamPlans.get(team);
    if (confirmedContent === undefined) return;

    trulyNew.forEach((m) => session.pendingLateMembers.add(m.id));
    const { failed } = await this.sendPlanToMembers({
      captainId,
      members: trulyNew.map((m) => m.id),
      content: confirmedContent,
      client,
    });
    if (failed.length) {
      const channelKey = team === "RED" ? "redTeamChat" : "blueTeamChat";
      const mentions = failed.map((memberId) => `<@${memberId}>`).join(" ");
      await DiscordUtil.sendMessage(
        channelKey,
        `I couldn't DM the plan to: ${mentions} - Please enable DMs from server members.`
      );
    }
    if (this.sessions.get(captainId) !== session) return;
    // A replacement captain may already be preparing an initial plan.
    if (session.stage === "awaitMessage" || session.stage === "awaitConfirm")
      return;

    const user = await client.users
      .fetch(captainId)
      .catch(() => null as User | null);
    if (!user) return;

    const template = this.buildTemplate(this.formatTeamList(session.members));
    const newIgns = session.members
      .filter((m) => session.pendingLateMembers.has(m.id))
      .map((m) => escapeText(m.ign))
      .join(", ");
    const context = this.getGameContextText();

    const promptContent = `New teammate(s) joined your ${team} team: ${newIgns}\n\n${context}\n\nThe last confirmed plan is automatically sent to new teammates who have DMs enabled. No action is needed unless you want to update it.\n\nTo update your plan, copy the entire next message, paste it into this DM and fill it in. You can send the update to everyone or only the new joiners.`;

    if (
      session.stage !== "awaitLateMessage" &&
      session.stage !== "awaitLateConfirm"
    ) {
      session.stage = "awaitLateMessage";
      session.latePromptMessage = undefined;
      session.lateTemplateMessage = undefined;
    }

    const edited = await session.latePromptMessage
      ?.edit({ content: promptContent })
      .catch(() => null);
    if (!edited) {
      session.latePromptMessage =
        (await this.safeSend(user, { content: promptContent })) ?? undefined;
      // A replacement prompt needs a fresh template after it.
      session.lateTemplateMessage = undefined;
    }
    if (!session.latePromptMessage) return;

    const editedTemplate = await session.lateTemplateMessage
      ?.edit({ content: template })
      .catch(() => null);
    if (!editedTemplate) {
      session.lateTemplateMessage =
        (await this.safeSend(user, { content: template })) ?? undefined;
    }
  }

  private mergeMembers(
    current: PlanMember[],
    incoming: PlanMember[]
  ): PlanMember[] {
    const merged = new Map<string, PlanMember>();
    for (const member of [...current, ...incoming]) {
      merged.set(member.id, { id: member.id, ign: member.ign });
    }
    return Array.from(merged.values());
  }

  private formatTeamList(members: PlanMember[]): string {
    return members.map((member) => `${member.ign} = `).join("\n");
  }

  private buildTemplate(teamList: string): string {
    return `**Mid Blocks Plan**\n\`\`\`\n${teamList}\n\`\`\`\n**Game Plan**\n\`\`\`\n${teamList}\n\`\`\``;
  }

  private getGameContextText(): string {
    return `${this.getMapContextText()}\n${this.getClassBansContextText()}`;
  }

  private getMapContextText(): string {
    const game = GameInstance.getInstance();

    const decidedMap = game.settings.map;
    if (decidedMap) {
      return `**Map:** ${prettifyName(decidedMap)}`;
    }

    const polledMaps = game.mapVoteManager?.maps ?? [];
    if (polledMaps.length) {
      return `**Map Poll Options:** ${polledMaps.map(prettifyName).join(", ")}`;
    }

    return "**Map:** Not decided yet";
  }

  private getClassBansContextText(): string {
    const game = GameInstance.getInstance();

    const limit = game.getClassBanLimit();
    const used = game.getTotalCaptainBans();
    const mode = game.classBanMode;
    const modifierLabel =
      game.settings.modifiers?.find((m) => m.category === "Class Bans")?.name ??
      null;

    const organiserBans: AnniClass[] =
      game.settings.organiserBannedClasses ?? [];
    const sharedCaptainBans: AnniClass[] =
      game.settings.sharedCaptainBannedClasses ?? [];
    game.settings.nonSharedCaptainBannedClasses ??= {
      [Team.RED]: [],
      [Team.BLUE]: [],
    };
    const byTeam = game.settings.nonSharedCaptainBannedClasses;

    const sharedBaseSet = new Set<AnniClass>([
      ...organiserBans,
      ...sharedCaptainBans,
    ]);

    let banType: string;
    if (modifierLabel) {
      banType = modifierLabel;
    } else if (limit <= 0) {
      banType = "No Bans";
    } else if (mode === "shared") {
      banType = "Captain Bans (Shared)";
    } else if (mode === "opponentOnly") {
      banType = "Captain Bans (Opponent Only)";
    } else {
      banType = "Captain Bans";
    }

    let sharedBans: AnniClass[] = [];
    let redCantUse: AnniClass[] = [];
    let blueCantUse: AnniClass[] = [];

    if (mode === "shared") {
      sharedBans = Array.from(
        new Set<AnniClass>([
          ...sharedBaseSet,
          ...(byTeam[Team.RED] ?? []),
          ...(byTeam[Team.BLUE] ?? []),
        ])
      );
    } else {
      sharedBans = Array.from(sharedBaseSet);
      redCantUse = (byTeam[Team.RED] ?? []).filter(
        (c) => !sharedBaseSet.has(c)
      );
      blueCantUse = (byTeam[Team.BLUE] ?? []).filter(
        (c) => !sharedBaseSet.has(c)
      );
    }

    const header =
      limit > 0
        ? `**Class Bans:** ${banType} (${used}/${limit})`
        : `**Class Bans:** ${banType}`;

    const sharedLine = `Shared: ${
      sharedBans.length
        ? sharedBans.map((c) => prettifyName(c)).join(", ")
        : "None"
    }`;
    const redLine = `Red can't use: ${
      redCantUse.length
        ? redCantUse.map((c) => prettifyName(c)).join(", ")
        : "None"
    }`;
    const blueLine = `Blue can't use: ${
      blueCantUse.length
        ? blueCantUse.map((c) => prettifyName(c)).join(", ")
        : "None"
    }`;

    return `${header}\n${sharedLine}\n${redLine}\n${blueLine}`;
  }

  private buildPlanDeliveryContent(planText: string): string {
    const header = this.getGameContextText();
    return `${header}\n\n${planText}`;
  }

  private async safeSend(
    user: User,
    payload: string | MessageCreateOptions
  ): Promise<Message | null> {
    try {
      if (typeof payload === "string") {
        return await user.send(payload);
      }
      return await user.send(payload);
    } catch {
      // No-op: DM failures shouldn't crash the flow.
      return null;
    }
  }

  private async sendPlanToMembers(params: {
    captainId: string;
    members: string[];
    content: string;
    client: Client;
  }): Promise<{ failed: string[]; sentCount: number }> {
    const { captainId, members, content, client } = params;
    const failed: string[] = [];
    const hook = this.debugHooks.get(captainId);
    const uniqueTargets = Array.from(new Set(members));
    const deliveryContent = this.buildPlanDeliveryContent(content);

    for (const memberId of uniqueTargets) {
      if (memberId === captainId) continue;
      if (this.transport) {
        const result = await this.transport(memberId, deliveryContent);
        if (result) {
          this.deliveryLog.set(
            memberId,
            (this.deliveryLog.get(memberId) ?? 0) + 1
          );
        } else {
          failed.push(memberId);
        }
        continue;
      }

      if (hook) {
        hook(memberId, deliveryContent);
        this.deliveryLog.set(
          memberId,
          (this.deliveryLog.get(memberId) ?? 0) + 1
        );
        continue; // In test mode, trust hook and skip real DM.
      }
      try {
        const user = await client.users
          .fetch(memberId)
          .catch(() => null as User | null);
        if (!user) {
          failed.push(memberId);
          continue;
        }
        const sent = await this.safeSend(user, deliveryContent);
        if (!sent) {
          failed.push(memberId);
          continue;
        }
        this.deliveryLog.set(
          memberId,
          (this.deliveryLog.get(memberId) ?? 0) + 1
        );
      } catch {
        failed.push(memberId);
      }
    }

    const sentCount =
      uniqueTargets.filter((id) => id !== captainId).length - failed.length;
    return { failed, sentCount };
  }
}
