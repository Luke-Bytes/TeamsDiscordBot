import type { StandaloneEvent } from "@prisma/client";
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  GuildMember,
  InteractionEditReplyOptions,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { eventService } from "../logic/EventService";
import { eventTeamService, MAX_EVENT_TEAMS } from "../logic/EventTeamService";
import {
  eventTeamBulkService,
  MAX_BULK_PLAYERS,
  type BulkTeamInput,
  type BulkTeamPlan,
} from "../logic/EventTeamBulkService";
import { eventDraftService } from "../logic/EventDraftService";
import {
  EventRequestError,
  eventRequestMessage,
} from "../logic/EventRequestError";
import { moveEventVoice } from "../logic/EventVoiceTransfers";
import { syncEventTeams } from "../logic/EventTeamDiscordSync";
import { fetchGuildMember } from "../util/DiscordFailures";
import { PermissionsUtil } from "../util/PermissionsUtil";
import { presentationColour } from "../util/DiscordPresentation";
import {
  OwnedInteractionSessions,
  type InteractionOwner,
} from "../util/OwnedInteractionSessions";
import { parseInteractionId } from "../util/InteractionRoutes";
import { eventDisplay, eventPages } from "./EventPresentation";
import { bulkPreviewText } from "./EventTeamBulkConfirmation";
import {
  confirmEventTeams,
  finishTeamMutation,
  mutateEventTeam,
  teamSyncText,
  type EventTeamMutation,
} from "./EventTeamCommands";
import {
  EVENT_MANAGEMENT_NAMESPACE,
  managementButton,
  managementRow,
  managementSelect,
  noMentions,
} from "./EventManagementPresentation";

export const TEAM_PANEL_BUTTONS = [
  "team-back",
  "team-refresh",
  "team-create",
  "team-prev",
  "team-next",
  "team-review",
  "team-confirm",
  "team-cancel",
] as const;
export const TEAM_PANEL_SELECTS = [
  "team-select",
  "team-action",
  "team-player",
] as const;
export const TEAM_PANEL_MODALS = ["team-form"] as const;

type Team = Awaited<ReturnType<typeof eventTeamService.list>>[number];
type Mode =
  | "assign"
  | "transfer"
  | "remove"
  | "captain-playing"
  | "captain-nonplaying";
type Control =
  | ButtonInteraction
  | StringSelectMenuInteraction
  | ModalSubmitInteraction;
type Task =
  | { kind: "teams"; event: StandaloneEvent; teams: Team[]; teamId?: string }
  | {
      kind: "players";
      event: StandaloneEvent;
      teamId: string;
      mode: Mode;
      page: number;
      choices: string[];
      selected: string[];
    }
  | { kind: "form"; event: StandaloneEvent; teamId?: string; parent: string }
  | {
      kind: "mutation";
      event: StandaloneEvent;
      teamId?: string;
      mutation: EventTeamMutation;
      text: string;
    }
  | {
      kind: "bulk";
      event: StandaloneEvent;
      teamId: string;
      input: BulkTeamInput;
      plan: BulkTeamPlan;
      page: number;
    }
  | {
      kind: "confirm-teams";
      event: StandaloneEvent;
      control?: { runId: string; expectedRevision: number };
      text: string;
    }
  | {
      kind: "voice";
      event: StandaloneEvent;
      direction: "start" | "end";
      text: string;
    };

const safe = { allowedMentions: noMentions };
const active = (event: StandaloneEvent) =>
  ["OPEN", "CLOSED"].includes(event.state);
const pageSize = 20;
function ownerOf(i: Control): InteractionOwner | undefined {
  if (!i.guildId || !i.guild || i.guild.id !== i.guildId || !i.channelId)
    return;
  return { userId: i.user.id, guildId: i.guildId, channelId: i.channelId };
}

export class EventTeamManagementPanel {
  private readonly sessions = new OwnedInteractionSessions<Task>();
  constructor(
    private readonly back: (
      owner: InteractionOwner,
      eventId: string
    ) => Promise<InteractionEditReplyOptions>
  ) {}

  isOwnedNavigation(i: ButtonInteraction) {
    const owner = ownerOf(i),
      route = parseInteractionId(i.customId, EVENT_MANAGEMENT_NAMESPACE);
    return (
      !!owner &&
      !!route &&
      !!this.sessions.get(route.token, owner) &&
      ["team-back", "team-refresh", "team-prev", "team-next"].includes(
        route.action
      )
    );
  }

  async open(
    owner: InteractionOwner,
    eventId: string,
    teamId?: string,
    content = ""
  ): Promise<InteractionEditReplyOptions> {
    const event = await eventService.get(owner.guildId, eventId);
    const [teams, rows, draft] = await Promise.all([
      eventTeamService.list(owner.guildId, event.id),
      eventService.roster(owner.guildId, event.id),
      eventDraftService.getDraft(owner.guildId, event.id),
    ]);
    const team = teams.find((t) => t.id === teamId);
    const token = this.sessions.create(owner, {
      kind: "teams",
      event,
      teams,
      teamId: team?.id,
    });
    const editable =
      active(event) &&
      !["ACTIVE", "AWAITING_CONFIRMATION", "INVALIDATED"].includes(
        draft?.draft.status ?? ""
      );
    const members = team?.memberships ?? [];
    const roster = new Map(rows.map((r) => [r.id, r]));
    const names = members.map(
      (m) =>
        `${eventDisplay(roster.get(m.signupId)?.minecraftUsername ?? "Unknown signup")} · ${m.kind === "PLAYER" ? "Player" : m.kind === "PLAYING_CAPTAIN" ? "Playing captain" : "Non-playing captain"}`
    );
    const summary = team
      ? `${members.filter((m) => m.kind !== "NON_PLAYING_CAPTAIN").length}/${team.playingCapacity ?? "unlimited"} playing slots\nRole: ${team.discordRoleId ? "saved" : "not provisioned"} · VC: ${team.discordVoiceChannelId ? "saved" : "not provisioned"} (use Sync to verify)\n\n${names.join("\n") || "No assigned players."}`
      : `${teams.length} teams · ${rows.filter((r) => r.status === "CONFIRMED" && !teams.some((t) => t.memberships.some((m) => m.signupId === r.id))).length} unassigned\n${event.teamsConfirmedAt ? "Teams confirmed." : "Teams not yet confirmed."}\nDraft: ${draft?.draft.status ?? "not started"}${draft?.configurationIssue ? "\nDraft configuration needs organiser attention." : ""}`;
    const actions = [
      { label: "Verify / reconcile Discord team resources", value: "sync" },
    ];
    if (active(event)) {
      actions.push(
        {
          label: "Move players to their team voice channels",
          value: "voice-start",
        },
        { label: "Move players back to picking voice", value: "voice-end" }
      );
      if (
        !event.teamsConfirmedAt &&
        (editable || draft?.draft.status === "AWAITING_CONFIRMATION")
      )
        actions.push({ label: "Confirm event teams", value: "confirm-teams" });
    }
    if (editable && team)
      actions.push(
        { label: "Edit name or playing capacity", value: "edit" },
        { label: "Assign unassigned players", value: "assign" },
        { label: "Assign / transfer ordinary players", value: "transfer" },
        { label: "Choose playing captain", value: "captain-playing" },
        { label: "Choose non-playing captain", value: "captain-nonplaying" },
        { label: "Remove a member", value: "remove" },
        { label: "Delete empty team", value: "delete" }
      );
    const components: NonNullable<
      InteractionEditReplyOptions["components"]
    >[number][] = [];
    if (teams.length)
      components.push(
        managementSelect(
          token,
          "team-select",
          "Choose a team",
          teams.map((t) => ({
            label: t.name.slice(0, 100),
            value: t.id,
            default: t.id === teamId,
          }))
        )
      );
    components.push(
      managementSelect(token, "team-action", "Team management actions", actions)
    );
    components.push(
      managementRow(
        managementButton(token, "team-back", team ? "All teams" : "Event"),
        managementButton(token, "team-refresh", "Refresh"),
        managementButton(
          token,
          "team-create",
          "Create team",
          ButtonStyle.Primary
        ).setDisabled(
          !editable ||
            !!event.teamsConfirmedAt ||
            teams.length >= MAX_EVENT_TEAMS
        )
      )
    );
    const longReport = content.length > 1800;
    return {
      ...safe,
      content: longReport ? "Operation details are attached." : content,
      attachments: [],
      ...(longReport
        ? {
            files: [
              new AttachmentBuilder(Buffer.from(content), {
                name: "event-team-operation.txt",
              }),
            ],
          }
        : {}),
      embeds: [
        new EmbedBuilder()
          .setTitle(
            team ? eventDisplay(team.name).slice(0, 256) : "Event teams"
          )
          .setColor(presentationColour.information)
          .setDescription(
            (summary.length > 3500
              ? summary.slice(0, 3450) + "\n… Use a player selector to browse."
              : summary
            ).slice(0, 4096)
          ),
      ],
      components,
    };
  }

  private async players(
    owner: InteractionOwner,
    event: StandaloneEvent,
    teamId: string,
    mode: Mode,
    page: number,
    selected: string[] = []
  ): Promise<InteractionEditReplyOptions> {
    const fresh = await eventService.get(owner.guildId, event.id);
    if (!active(fresh) || fresh.revision !== event.revision)
      throw new EventRequestError(
        "The event changed. Refresh team management."
      );
    const [teams, roster] = await Promise.all([
      eventTeamService.list(owner.guildId, event.id),
      eventService.roster(owner.guildId, event.id),
    ]);
    const team = teams.find((t) => t.id === teamId);
    if (!team) throw new EventRequestError("Team no longer exists.");
    const memberships = new Map(
      teams.flatMap((t) =>
        t.memberships.map(
          (m) => [m.signupId, { membership: m, team: t }] as const
        )
      )
    );
    const eligible = roster.filter((r) => {
      if (r.status !== "CONFIRMED") return false;
      const m = memberships.get(r.id);
      if (mode === "remove") return m?.team.id === teamId;
      if (r.identityIssue) return false;
      if (mode.startsWith("captain")) return !m || m.team.id === teamId;
      return (
        !m ||
        (mode === "transfer" &&
          m.team.id !== teamId &&
          m.membership.kind === "PLAYER")
      );
    });
    const valid = new Set(eligible.map((r) => r.id));
    selected = selected.filter((id) => valid.has(id));
    const count = Math.max(1, Math.ceil(eligible.length / pageSize));
    page = Math.max(0, Math.min(count - 1, page));
    const shown = eligible.slice(page * pageSize, (page + 1) * pageSize);
    const token = this.sessions.create(owner, {
      kind: "players",
      event,
      teamId,
      mode,
      page,
      choices: shown.map((r) => r.id),
      selected,
    });
    const bulk = mode === "assign" || mode === "transfer";
    const components: NonNullable<
      InteractionEditReplyOptions["components"]
    >[number][] = [];
    if (shown.length) {
      const select = new StringSelectMenuBuilder()
        .setCustomId(`${EVENT_MANAGEMENT_NAMESPACE}team-player:${token}`)
        .setPlaceholder("Choose players on this page")
        .setMinValues(bulk ? 0 : 1)
        .setMaxValues(bulk ? shown.length : 1)
        .addOptions(
          shown.map((r) => ({
            label: (
              r.minecraftUsername + (r.identityIssue ? " — account review" : "")
            ).slice(0, 100),
            value: r.id,
            description: (
              memberships.get(r.id)?.team.name ?? "Unassigned"
            ).slice(0, 100),
            default: selected.includes(r.id),
          }))
        );
      components.push(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)
      );
    }
    components.push(
      managementRow(
        managementButton(token, "team-prev", "Previous").setDisabled(
          page === 0
        ),
        managementButton(token, "team-next", "Next").setDisabled(
          page === count - 1
        ),
        managementButton(token, "team-back", "Back"),
        ...(bulk
          ? [
              managementButton(
                token,
                "team-review",
                `Review ${selected.length} selected`,
                ButtonStyle.Primary
              ).setDisabled(!selected.length),
            ]
          : [])
      )
    );
    return {
      ...safe,
      content: "",
      attachments: [],
      embeds: [
        new EmbedBuilder()
          .setTitle(
            `${eventDisplay(team.name)} · ${mode.replace(/-/g, " ")}`.slice(
              0,
              256
            )
          )
          .setDescription(
            `${eligible.length} eligible players. ${bulk ? "Selections are retained across pages. Review before saving." : "Select a player to review the change."}`
          )
          .setFooter({
            text: `Page ${page + 1}/${count} · ${selected.length} selected`,
          })
          .setColor(presentationColour.information),
      ],
      components,
    };
  }

  private confirmation(
    owner: InteractionOwner,
    task: Extract<Task, { kind: "mutation" | "confirm-teams" | "voice" }>
  ): InteractionEditReplyOptions {
    const token = this.sessions.create(owner, task);
    return {
      ...safe,
      content: task.text,
      embeds: [],
      attachments: [],
      components: [
        managementRow(
          managementButton(
            token,
            "team-confirm",
            "Confirm",
            ButtonStyle.Danger
          ),
          managementButton(token, "team-cancel", "Cancel")
        ),
      ],
    };
  }

  private bulk(
    owner: InteractionOwner,
    task: Extract<Task, { kind: "bulk" }>
  ): InteractionEditReplyOptions {
    const pages = eventPages(bulkPreviewText(task.plan), 3500);
    const page = Math.max(0, Math.min(task.page, pages.length - 1));
    const token = this.sessions.create(owner, { ...task, page });
    return {
      ...safe,
      content: "",
      attachments: [],
      embeds: [
        new EmbedBuilder()
          .setTitle("Review exact assignment batch")
          .setDescription(pages[page])
          .setColor(presentationColour.information)
          .setFooter({ text: `Page ${page + 1}/${pages.length}` }),
      ],
      components: [
        managementRow(
          managementButton(token, "team-prev", "Previous").setDisabled(
            page === 0
          ),
          managementButton(token, "team-next", "Next").setDisabled(
            page >= pages.length - 1
          ),
          managementButton(
            token,
            "team-confirm",
            "Confirm assignment",
            ButtonStyle.Success
          ).setDisabled(
            !!task.plan.errors.length ||
              !task.plan.entries.some((e) => e.action !== "skip")
          ),
          managementButton(token, "team-cancel", "Cancel")
        ),
      ],
    };
  }

  async handle(i: Control) {
    const owner = ownerOf(i),
      route = parseInteractionId(i.customId, EVENT_MANAGEMENT_NAMESPACE);
    const task = owner && route && this.sessions.get(route.token, owner);
    if (
      !owner ||
      !route ||
      !task ||
      !PermissionsUtil.hasRole(i.member as GuildMember, "organiserRole")
    ) {
      await i.reply({
        ...safe,
        content:
          "This team panel expired or you no longer have permission. Reopen /event manage.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    try {
      const action = route.action;
      const values = i.isStringSelectMenu() ? i.values : [];
      if (
        !i.isModalSubmit() &&
        task.kind === "teams" &&
        (action === "team-create" ||
          (action === "team-action" && values[0] === "edit"))
      ) {
        const team =
          action === "team-create"
            ? undefined
            : task.teams.find((t) => t.id === task.teamId);
        if (action !== "team-create" && !team)
          throw new EventRequestError("Choose a team.");
        const token = this.sessions.create(owner, {
          kind: "form",
          event: task.event,
          teamId: team?.id,
          parent: route.token,
        });
        const name = new TextInputBuilder()
          .setCustomId("name")
          .setLabel("Team name")
          .setStyle(TextInputStyle.Short)
          .setMaxLength(100)
          .setRequired(true);
        if (team) name.setValue(team.name);
        const capacity = new TextInputBuilder()
          .setCustomId("capacity")
          .setLabel("Playing capacity (0 = unlimited)")
          .setStyle(TextInputStyle.Short)
          .setMaxLength(10)
          .setRequired(true)
          .setValue(String(team?.playingCapacity ?? 0));
        await i.showModal(
          new ModalBuilder()
            .setCustomId(`${EVENT_MANAGEMENT_NAMESPACE}team-form:${token}`)
            .setTitle(team ? "Edit event team" : "Create event team")
            .addComponents(
              new ActionRowBuilder<TextInputBuilder>().addComponents(name),
              new ActionRowBuilder<TextInputBuilder>().addComponents(capacity)
            )
        );
        return;
      }
      if (i.isModalSubmit() && !i.isFromMessage())
        throw new EventRequestError(
          "This editor is no longer connected to its panel."
        );
      if (
        i.isButton() &&
        this.isOwnedNavigation(i) &&
        !this.sessions.allowNavigation(route.token, owner)
      )
        throw new EventRequestError("Wait a moment before continuing.");
      if (!this.sessions.consume(route.token, owner))
        throw new EventRequestError("This control has already been used.");
      await i.deferUpdate();
      const member = await fetchGuildMember(i.guild!, i.user.id);
      if (!member || !PermissionsUtil.hasRole(member, "organiserRole"))
        throw new EventRequestError(
          "You no longer have permission to manage events."
        );
      const context = { client: i.client, guildId: owner.guildId };
      const event = task.event;
      let payload: InteractionEditReplyOptions;
      if (i.isModalSubmit()) {
        if (
          task.kind !== "form" ||
          action !== "team-form" ||
          !this.sessions.consume(task.parent, owner)
        )
          throw new EventRequestError("The team editor changed. Reopen it.");
        const name = i.fields.getTextInputValue("name"),
          raw = i.fields.getTextInputValue("capacity").trim();
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
          throw new EventRequestError("Capacity must be a whole number.");
        const capacity = Number(raw) || null;
        const mutation: EventTeamMutation = task.teamId
          ? { kind: "edit", teamId: task.teamId, name, capacity }
          : { kind: "create", name, capacity };
        const result = await mutateEventTeam(
          context,
          event.id,
          mutation,
          event.revision
        );
        payload = await this.saved(owner, event.id, task.teamId, result);
      } else if (task.kind === "teams") {
        const team = task.teams.find((t) => t.id === task.teamId);
        if (action === "team-back")
          payload = team
            ? await this.open(owner, event.id)
            : await this.back(owner, event.id);
        else if (action === "team-refresh")
          payload = await this.open(owner, event.id, team?.id);
        else if (
          action === "team-select" &&
          task.teams.some((t) => t.id === values[0])
        )
          payload = await this.open(owner, event.id, values[0]);
        else if (action === "team-action") {
          const value = values[0];
          if (value === "sync")
            payload = await this.saved(
              owner,
              event.id,
              team?.id,
              teamSyncText(
                await syncEventTeams(i.client, owner.guildId, event.id, true),
                true
              )
            );
          else if (value === "voice-start" || value === "voice-end")
            payload = this.confirmation(owner, {
              kind: "voice",
              event,
              direction: value === "voice-start" ? "start" : "end",
              text: `Move confirmed assigned players for **${eventDisplay(event.title)}** ${value === "voice-start" ? "from their current voice channels to their own team voice channels" : "from their own team or combined-side voice channels back to picking voice"}?`,
            });
          else if (value === "confirm-teams") {
            const draft = await eventDraftService.getDraft(
              owner.guildId,
              event.id
            );
            const control =
              draft?.draft.status === "AWAITING_CONFIRMATION"
                ? {
                    runId: draft.draft.runId,
                    expectedRevision: draft.draft.revision,
                  }
                : undefined;
            payload = this.confirmation(owner, {
              kind: "confirm-teams",
              event,
              control,
              text: `Confirm teams for **${eventDisplay(event.title)}**? Existing event capacity and draft checks apply.`,
            });
          } else if (team && value === "delete")
            payload = this.confirmation(owner, {
              kind: "mutation",
              event,
              teamId: team.id,
              mutation: { kind: "delete", teamId: team.id },
              text: `Delete **${eventDisplay(team.name)}**? Only empty teams can be deleted.`,
            });
          else if (
            team &&
            [
              "assign",
              "transfer",
              "remove",
              "captain-playing",
              "captain-nonplaying",
            ].includes(value)
          )
            payload = await this.players(
              owner,
              event,
              team.id,
              value as Mode,
              0
            );
          else throw new EventRequestError("Choose an available team action.");
        } else throw new EventRequestError("Unknown team control.");
      } else if (task.kind === "players") {
        if (action === "team-back")
          payload = await this.open(owner, event.id, task.teamId);
        else if (action === "team-prev" || action === "team-next")
          payload = await this.players(
            owner,
            event,
            task.teamId,
            task.mode,
            task.page + (action === "team-prev" ? -1 : 1),
            task.selected
          );
        else if (
          action === "team-player" &&
          values.every((v) => task.choices.includes(v))
        ) {
          if (task.mode === "assign" || task.mode === "transfer") {
            const selected = [
              ...new Set([
                ...task.selected.filter((id) => !task.choices.includes(id)),
                ...values,
              ]),
            ];
            if (selected.length > MAX_BULK_PLAYERS)
              throw new EventRequestError(
                `Choose at most ${MAX_BULK_PLAYERS} players per batch.`
              );
            payload = await this.players(
              owner,
              event,
              task.teamId,
              task.mode,
              task.page,
              selected
            );
          } else {
            if (values.length !== 1)
              throw new EventRequestError("Choose exactly one player.");
            const row = (
              await eventService.roster(owner.guildId, event.id)
            ).find((r) => r.id === values[0]);
            if (!row) throw new EventRequestError("Player no longer exists.");
            const mutation: EventTeamMutation =
              task.mode === "remove"
                ? { kind: "remove", signupId: row.id }
                : {
                    kind: "captain",
                    teamId: task.teamId,
                    signupId: row.id,
                    playing: task.mode === "captain-playing",
                  };
            payload = this.confirmation(owner, {
              kind: "mutation",
              event,
              teamId: task.teamId,
              mutation,
              text: `${task.mode === "remove" ? "Remove" : task.mode === "captain-playing" ? "Set as playing captain:" : "Set as non-playing captain:"} **${eventDisplay(row.minecraftUsername)}**?`,
            });
          }
        } else if (
          action === "team-review" &&
          task.selected.length &&
          (task.mode === "assign" || task.mode === "transfer")
        ) {
          const input = {
            guildId: owner.guildId,
            eventId: event.id,
            teamId: task.teamId,
            players: task.selected.join(" "),
            transfer: task.mode === "transfer",
          };
          const plan = await eventTeamBulkService.preview(input);
          payload = this.bulk(owner, {
            kind: "bulk",
            event,
            teamId: task.teamId,
            input,
            plan,
            page: 0,
          });
        } else throw new EventRequestError("Unknown player control.");
      } else if (
        task.kind === "bulk" &&
        (action === "team-prev" || action === "team-next")
      )
        payload = this.bulk(owner, {
          ...task,
          page: task.page + (action === "team-prev" ? -1 : 1),
        });
      else if (action === "team-cancel")
        payload = await this.open(
          owner,
          event.id,
          "teamId" in task ? task.teamId : undefined,
          "Cancelled. No changes made."
        );
      else if (action === "team-confirm") {
        if (task.kind === "mutation")
          payload = await this.saved(
            owner,
            event.id,
            task.teamId,
            await mutateEventTeam(
              context,
              event.id,
              task.mutation,
              event.revision
            )
          );
        else if (task.kind === "bulk") {
          const result = await eventTeamBulkService.confirm(
            task.input,
            task.plan,
            event.revision
          );
          payload = await this.saved(
            owner,
            event.id,
            task.teamId,
            await finishTeamMutation(
              context,
              event.id,
              `Bulk assignment saved. Assigned: ${result.assigned}; transferred: ${result.transferred}; unchanged: ${result.skipped}.`
            )
          );
        } else if (task.kind === "confirm-teams")
          payload = await this.saved(
            owner,
            event.id,
            undefined,
            await confirmEventTeams(
              context,
              event.id,
              task.control,
              event.revision
            )
          );
        else if (task.kind === "voice") {
          const fresh = await eventService.get(owner.guildId, event.id);
          if (fresh.revision !== event.revision)
            throw new EventRequestError(
              "The event changed. Review the voice action again."
            );
          payload = await this.saved(
            owner,
            event.id,
            undefined,
            await moveEventVoice(i.guild!, fresh, task.direction, i.user.id)
          );
        } else throw new EventRequestError("Unknown confirmation.");
      } else throw new EventRequestError("Unknown team control.");
      try {
        await i.editReply(payload);
      } catch (error) {
        console.warn("[events] Team panel delivery failed", error);
        await i.followUp({
          ...safe,
          content:
            "The panel update could not be delivered. Inspect /event manage before repeating an action.",
          flags: MessageFlags.Ephemeral,
        });
      }
    } catch (error) {
      const payload = {
        ...safe,
        content: `${eventRequestMessage(error)} Reopen /event manage to inspect current state.`,
        flags: MessageFlags.Ephemeral as const,
      };
      if (i.deferred || i.replied) await i.followUp(payload);
      else await i.reply(payload);
    }
  }

  private async saved(
    owner: InteractionOwner,
    eventId: string,
    teamId: string | undefined,
    result: string
  ) {
    try {
      return await this.open(owner, eventId, teamId, result);
    } catch {
      return {
        ...safe,
        content: `${result.slice(0, 1700)}\nPanel refresh failed. Reopen /event manage.`,
        embeds: [],
        components: [],
        attachments: [],
      };
    }
  }
}
