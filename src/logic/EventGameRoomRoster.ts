import { createHash } from "crypto";
import type { EventDatabase } from "./EventTransaction";
import { currentRosterEligibility } from "./EventGameRoster";
import type { EventGame } from "@prisma/client";
import { AttachmentBuilder, type Message, type TextChannel } from "discord.js";
import { presentationText } from "../util/DiscordPresentation";
import { EventRequestError } from "./EventRequestError";
import { definitiveCreateFailure } from "./EventTeamDiscordResources";
import {
  effectiveRoster,
  currentRosterNames,
  rosterLocked,
  verifiedRosterTeam,
} from "./EventGameRosterState";
import { gameRooms, type GameRoom } from "./EventGameRoomState";

const colours = { RED: "🟥", BLUE: "🟦", GREEN: "🟩", YELLOW: "🟨" };

export function sideRosterPayload(
  game: EventGame,
  side: EventGame["sides"][number],
  roleIds: string[],
  marker?: string,
  memberIds: string[] = [],
  displayPlayers = effectiveRoster(game)
) {
  if (roleIds.length > 100)
    throw new EventRequestError("The side has too many roles to notify.");
  const roles = [
    ...roleIds.map((id) => "<@&" + id + ">"),
    ...memberIds.map((id) => "<@" + id + ">"),
  ].join(" ");
  const label = side.colour
    ? colours[side.colour] +
      " " +
      side.colour[0] +
      side.colour.slice(1).toLowerCase()
    : presentationText(side.label);
  const players = displayPlayers.filter((p) => p.sideId === side.id);
  const names = players
    .map((p) => p.minecraftUsername)
    .filter((name) => /^[a-zA-Z0-9_]{1,16}$/.test(name));
  const unknown = side.teams.some(
    (team) => !verifiedRosterTeam(game, team.teamId)
  );
  const gameLabel = marker
    ? `[Game #${game.number}](${marker})`
    : `Game #${game.number}`;
  const head = [
    roles,
    "**" +
      label +
      " — Locked roster (" +
      (unknown ? "at least " : "") +
      players.length +
      ")** · " +
      gameLabel,
    unknown ? "Some team rosters could not be verified." : "",
    names.length !== players.length
      ? "Some saved usernames are invalid; ask an organiser."
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  const list = names.length
    ? "\n```\n" + names.join("\n") + "\n```"
    : "\nNo verified usernames.";
  if (head.length + list.length <= 2000)
    return { content: head + list, files: [] as AttachmentBuilder[] };
  const content = head + "\nFull copyable roster attached.";
  if (content.length > 2000)
    throw new EventRequestError(
      "The side roster notification exceeds Discord limits."
    );
  return {
    content,
    files: [
      new AttachmentBuilder(Buffer.from(names.join("\n")), {
        name: "locked-roster.txt",
      }),
    ],
  };
}

function markerFor(channel: TextChannel, room: GameRoom) {
  const token = createHash("sha256").update(room.token).digest("hex");
  return `https://discord.com/channels/${channel.guild.id}/${channel.id}#event-game-roster-${token}`;
}

/** One intentional ping per room. Recover only exact bot-authored messages
 * after an uncertain send; edit saved messages without another ping. */
export async function syncRoomRoster(
  channel: TextChannel,
  initial: EventGame,
  room: GameRoom,
  save: (next: GameRoom, expected: GameRoom) => Promise<EventGame>,
  reload: () => Promise<EventGame>,
  db: EventDatabase
) {
  const marker = markerFor(channel, room);
  const matches = (message: Message) =>
    message.author.id === room.botId &&
    message.content.includes(`](${marker})`);
  const payloadFor = async (game: EventGame) => {
    const side = game.sides.find((s) => room.key === s.id + ":text");
    const currentRoom = gameRooms(game).find((r) => r.key === room.key);
    if (
      !side ||
      game.status !== "SCHEDULED" ||
      !rosterLocked(game) ||
      currentRoom?.token !== room.token ||
      currentRoom.channelId !== room.channelId
    )
      throw new EventRequestError(
        "The game or side room changed. Retry the room command."
      );
    const rows = await currentRosterEligibility(db, game);
    return sideRosterPayload(
      game,
      side,
      room.roleIds,
      marker,
      room.memberIds,
      currentRosterNames(
        effectiveRoster(game),
        rows.flatMap((r) => r.eligible)
      )
    );
  };

  let game = initial;
  let message: Message;
  if (room.rosterMessageId === null) {
    const found = (await channel.messages.fetch({ limit: 100 })).filter(
      matches
    );
    if (found.size !== 1)
      throw new EventRequestError(
        "A locked roster notification is uncertain. Check the side channel; no duplicate ping was sent."
      );
    message = found.first()!;
    game = await save({ ...room, rosterMessageId: message.id }, room);
  } else if (room.rosterMessageId) {
    message = await channel.messages.fetch(room.rosterMessageId);
    if (!matches(message))
      throw new EventRequestError(
        "The saved roster message has unexpected ownership."
      );
  } else {
    await payloadFor(game);
    const claimed = { ...room, rosterMessageId: null };
    game = await save(claimed, room);
    // Do not send stale roster data if a swap raced with the durable claim.
    let freshPayload: Awaited<ReturnType<typeof payloadFor>>;
    try {
      game = await reload();
      freshPayload = await payloadFor(game);
    } catch (error) {
      await save({ ...room, rosterMessageId: undefined }, claimed);
      throw error;
    }
    try {
      message = await channel.send({
        ...freshPayload,
        allowedMentions: {
          parse: [],
          roles: room.roleIds,
          users: room.memberIds ?? [],
        },
        nonce: room.token.replace(/-/g, "").slice(0, 24),
        enforceNonce: true,
      });
    } catch (error) {
      if (definitiveCreateFailure(error))
        await save({ ...room, rosterMessageId: undefined }, claimed);
      throw new EventRequestError(
        "The roster notification could not be confirmed. Check the side channel and retry /event-game rooms."
      );
    }
    game = await save({ ...room, rosterMessageId: message.id }, claimed);
  }

  // A concurrent swap may land while a Discord edit is in flight. Re-read
  // after editing so an older operation cannot silently leave a stale roster.
  for (let attempt = 0; attempt < 3; attempt++) {
    game = await reload();
    const payload = await payloadFor(game);
    if (
      message.content !== payload.content ||
      payload.files.length ||
      message.attachments.size
    )
      message = await message.edit({
        ...payload,
        attachments: [],
        allowedMentions: { parse: [] },
      });
    const latest = await reload();
    if (latest.revision === game.revision) return latest;
  }
  throw new EventRequestError(
    "The roster changed during notification. Retry /event-game rooms."
  );
}
