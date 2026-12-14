import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Message,
} from "discord.js";
import { PlayerInstance } from "../../database/PlayerInstance";

export type TeamPickingSessionState = "inProgress" | "cancelled" | "finalized";

/** Actual response surface shared by slash, component and automatic starts. */
export type TeamPickingResponse = Pick<
  ChatInputCommandInteraction,
  "deferred" | "replied" | "deferReply" | "editReply"
>;

export abstract class TeamPickingSession {
  public state: TeamPickingSessionState = "inProgress";
  public embedMessage?: Message<boolean>;
  public abstract getState(): TeamPickingSessionState;
  public cancelSession?(): Promise<void> | void;
  public handleUnregister?(discordSnowflake: string): Promise<void> | void;

  public abstract initialize(interaction: TeamPickingResponse): Promise<void>;
  public abstract handleInteraction(
    interaction: ButtonInteraction
  ): Promise<void>;
  public abstract handleMessage(message: Message<boolean>): Promise<void>;

  // Optional: draft sessions may accept late signups before late picking starts
  public registerLateSignup?(player: PlayerInstance): Promise<void> | void;
}
