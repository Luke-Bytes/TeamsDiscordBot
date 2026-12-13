import { EventRequestError } from "../logic/EventRequestError";
import {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  EmbedBuilder,
  SlashCommandBuilder,
} from "discord.js";
import type { StandaloneEvent } from "@prisma/client";
import { eventTeamService } from "../logic/EventTeamService";
import {
  eventTeamBulkService,
  MAX_BULK_INPUT,
} from "../logic/EventTeamBulkService";
import { eventDraftService } from "../logic/EventDraftService";
import { eventService } from "../logic/EventService";
import {
  preflightEventTeams,
  repairEventTeamResource,
  syncEventTeams,
  EventTeamSyncResult,
} from "../logic/EventTeamDiscordSync";
import { eventTeamListEmbeds } from "./EventPresentation";
import { refreshEventDraft } from "./EventDraftPresentation";
import { presentationText } from "../util/DiscordPresentation";

export function registerEventTeamCommands(data: SlashCommandBuilder) {
  data.addSubcommandGroup((group) => {
    group.setName("team").setDescription("Manage standalone event teams");
    for (const action of [
      "create",
      "edit",
      "captain",
      "assign",
      "bulk-assign",
      "transfer",
      "remove",
      "delete",
      "list",
      "confirm",
      "sync",
    ]) {
      group.addSubcommand((sub) => {
        sub
          .setName(action)
          .setDescription(`${action} event teams or memberships`);
        if (
          [
            "edit",
            "captain",
            "assign",
            "bulk-assign",
            "transfer",
            "delete",
          ].includes(action)
        )
          sub.addStringOption((o) =>
            o
              .setName("team")
              .setDescription("Event team")
              .setAutocomplete(true)
              .setRequired(true)
          );
        if (["captain", "assign", "transfer", "remove"].includes(action))
          sub.addStringOption((o) => {
            o.setName("participant")
              .setDescription(
                action === "assign"
                  ? "Minecraft IGNs or Discord IDs separated by spaces"
                  : "Event signup"
              )
              .setAutocomplete(true)
              .setRequired(true);
            if (action === "assign") o.setMaxLength(MAX_BULK_INPUT);
            return o;
          });
        if (action === "bulk-assign") {
          sub.addStringOption((o) =>
            o
              .setName("players")
              .setDescription(
                "Minecraft IGNs or Discord mentions/IDs separated by commas or spaces"
              )
              .setMaxLength(2000)
              .setRequired(true)
          );
          sub.addBooleanOption((o) =>
            o
              .setName("transfer")
              .setDescription(
                "Allow moving ordinary players from other event teams (default false)"
              )
          );
        }
        if (action === "captain")
          sub.addBooleanOption((o) =>
            o
              .setName("playing")
              .setDescription("Captain participates as a player")
              .setRequired(true)
          );
        if (["create", "edit"].includes(action)) {
          sub.addStringOption((o) =>
            o
              .setName("name")
              .setDescription("Team name")
              .setMaxLength(80)
              .setRequired(action === "create")
          );
          sub.addIntegerOption((o) =>
            o
              .setName("capacity")
              .setDescription("Playing slots; 0 clears the limit")
              .setMinValue(0)
          );
        }
        if (action === "sync") {
          sub.addStringOption((o) =>
            o
              .setName("team")
              .setDescription("Team with an uncertain operation (repair only)")
              .setAutocomplete(true)
          );
          sub.addStringOption((o) =>
            o.setName("token").setDescription("Exact uncertain operation token")
          );
          sub.addStringOption((o) =>
            o
              .setName("resource")
              .setDescription("Exact resource ID verified in the audit log")
          );
          sub.addBooleanOption((o) =>
            o
              .setName("investigated")
              .setDescription(
                "Authorise retry only after investigating absent creation evidence"
              )
          );
        }
        return sub.addStringOption((o) =>
          o
            .setName("event")
            .setDescription("Event (defaults to current)")
            .setAutocomplete(true)
        );
      });
    }
    return group;
  });
}

export async function eventTeamAutocomplete(
  i: AutocompleteInteraction,
  name: string,
  query: string
) {
  try {
    const guildId = i.guildId!;
    const event = await eventService.get(
      guildId,
      i.options.getString("event") || undefined
    );
    const options =
      name === "team"
        ? (await eventTeamService.list(guildId, event.id)).map((t) => ({
            name: t.name,
            value: t.id,
          }))
        : (await eventService.roster(guildId, event.id))
            .filter((r) => r.status === "CONFIRMED")
            .map((r) => ({ name: r.minecraftUsername, value: r.id }));
    await i.respond(
      options
        .filter((o) => `${o.name} ${o.value}`.toLowerCase().includes(query))
        .slice(0, 25)
        .map((o) => ({ ...o, name: o.name.slice(0, 100) }))
    );
  } catch {
    await i.respond([]);
  }
}

export function teamSyncText(
  result: EventTeamSyncResult,
  requireRosterVerification = false
): string {
  const report = result.rosterVerification;
  const lines = result.complete
    ? [
        requireRosterVerification && !report
          ? "Team resource sync completed. No confirmed active roster was verified."
          : report?.expected
            ? "Team roles and channels are up to date."
            : "Team resource and pending membership sync completed.",
      ]
    : [
        "Team changes are saved, but some Discord updates are still pending. Use /event team sync.",
        ...result.failures.map((f) => `${f.code}: ${f.message}`),
        ...result.uncertainOperations.map(
          (f) => `Team ${f.teamId}: ${f.resource} — operation token ${f.token}`
        ),
        `Pending memberships: ${result.pendingMemberships ?? "unknown"}`,
      ];
  if (report) {
    lines.push(
      "",
      `**Roles verified after sync: ${report.verified}/${report.expected} saved assignments**`,
      ...report.teams.map(
        (team) =>
          `• ${presentationText(team.teamName)}: ${team.verified}/${team.expected}` +
          (team.missing ? ` · ${team.missing} missing` : "") +
          (team.absent ? ` · ${team.absent} not in server` : "") +
          (team.unknown ? ` · ${team.unknown} unverified` : "")
      ),
      `Missing: ${report.missing} · Not in server: ${report.absent} · Unverified: ${report.unknown}`,
      ...(report.expected === 0
        ? ["No saved confirmed assignments to verify."]
        : [])
    );
  } else if (requireRosterVerification && !result.complete) {
    lines.push("Full roster verification did not complete.");
  }
  return lines.join("\n");
}

export async function requireTeamPreflight(
  i: { client: ChatInputCommandInteraction["client"]; guildId: string | null },
  eventId: string
) {
  const result = await preflightEventTeams(i.client, i.guildId!, eventId);
  if (!result.ok)
    throw new EventRequestError(
      result.failures.map((f) => f.message).join("\n") ||
        "Event team preflight failed."
    );
}

export async function confirmEventTeams(
  i: { client: ChatInputCommandInteraction["client"]; guildId: string | null },
  eventId: string,
  control?: { runId: string; expectedRevision: number }
) {
  const guildId = i.guildId!;
  const result = await eventDraftService.confirmTeams(
    guildId,
    eventId,
    control
  );
  if (control) {
    try {
      await refreshEventDraft(i.client, guildId, eventId);
    } catch {
      console.warn("[events] Draft display update pending");
    }
  }
  if (result.draft?.status === "INVALIDATED")
    return "Draft invalidated. Cancel it before restarting.";
  const sync = await syncEventTeams(i.client, guildId, eventId);
  return `Teams confirmed.\n${teamSyncText(sync)}`;
}

export async function executeEventTeam(
  i: ChatInputCommandInteraction,
  event: StandaloneEvent
): Promise<string | EmbedBuilder[]> {
  const guild = i.guildId!,
    id = event.id,
    o = i.options,
    action = o.getSubcommand();
  const service = eventTeamService;
  if (action === "list") {
    const [teams, roster] = await Promise.all([
      service.list(guild, id),
      eventService.roster(guild, id),
    ]);
    return eventTeamListEmbeds(event, roster, teams);
  }
  if (action === "sync") {
    const team = o.getString("team"),
      token = o.getString("token"),
      resource = o.getString("resource"),
      investigated = o.getBoolean("investigated");
    if (team || token || resource || investigated) {
      if (!team || !token || !!resource === !!investigated)
        throw new EventRequestError(
          "Provide team, exact token and either resource ID or investigated:true."
        );
      return teamSyncText(
        await repairEventTeamResource(
          i.client,
          guild,
          id,
          team,
          resource
            ? { token, action: "recover", resourceId: resource }
            : { token, action: "retry", investigated: true }
        )
      );
    }
    return teamSyncText(await syncEventTeams(i.client, guild, id, true), true);
  }
  if (action === "confirm") {
    const view = await eventDraftService.getDraft(guild, id);
    const control =
      view?.draft.status === "AWAITING_CONFIRMATION"
        ? { runId: view.draft.runId, expectedRevision: view.draft.revision }
        : undefined;
    return confirmEventTeams(i, id, control);
  }
  switch (action) {
    case "create":
      await service.create(guild, id, {
        name: o.getString("name", true),
        playingCapacity: o.getInteger("capacity") || null,
      });
      break;
    case "edit": {
      const name = o.getString("name"),
        capacity = o.getInteger("capacity");
      if (name === null && capacity === null)
        throw new EventRequestError("Specify name or capacity.");
      await service.update(guild, id, o.getString("team", true), {
        ...(name !== null ? { name } : {}),
        ...(capacity !== null ? { playingCapacity: capacity || null } : {}),
      });
      break;
    }
    case "captain":
      await service.setCaptain(
        guild,
        id,
        o.getString("team", true),
        o.getString("participant", true),
        o.getBoolean("playing", true)
          ? "PLAYING_CAPTAIN"
          : "NON_PLAYING_CAPTAIN"
      );
      break;
    case "assign": {
      const result = await eventTeamBulkService.assign({
        guildId: guild,
        eventId: id,
        teamId: o.getString("team", true),
        players: o.getString("participant", true),
      });
      const summary = `Team assignment saved. Assigned: ${result.assigned}; already in team: ${result.skipped}.`;
      if (!result.assigned) return summary;
      try {
        return `${summary}\n${teamSyncText(await syncEventTeams(i.client, guild, id))}`;
      } catch {
        return `${summary}\nDiscord team updates are pending. Use /event team sync.`;
      }
    }
    case "transfer":
      await service.transfer(
        guild,
        id,
        o.getString("participant", true),
        o.getString("team", true)
      );
      break;
    case "remove":
      await service.remove(guild, id, o.getString("participant", true));
      break;
    case "delete":
      await service.delete(guild, id, o.getString("team", true));
      break;
    default:
      throw new EventRequestError("Unknown event team operation.");
  }
  const confirmations: Record<string, string> = {
    create: "Team created.",
    edit: "Team updated.",
    captain: "Captain updated.",
    transfer: "Player transferred.",
    remove: "Player removed from the team.",
    delete: "Team deleted.",
  };
  return `${confirmations[action] ?? "Team updated."}\n${teamSyncText(await syncEventTeams(i.client, guild, id))}`;
}
