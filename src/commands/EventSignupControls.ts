import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";

export const SIGN_NAMESPACE = "ux:sign:" as const;
export const SIGN_PUBLIC_ROUTES = [
  "ux:sign:up:",
  "ux:sign:view:",
  "ux:sign:edit:",
  "ux:sign:withdraw:",
] as const;
export const SIGN_CONFIRM_ROUTES = [
  "ux:sign:confirm:",
  "ux:sign:cancel:",
] as const;

const eventIdPattern = /^[a-zA-Z0-9_-]{1,64}$/;

export function parseSignupControl(customId: string) {
  const match = /^ux:sign:(up|view|edit|withdraw):([^:]+)$/.exec(customId);
  if (!match || !eventIdPattern.test(match[2])) return;
  const action = match[1] as "up" | "view" | "edit" | "withdraw";
  return { action, eventId: match[2] };
}

function button(
  eventId: string,
  action: string,
  label: string,
  style: ButtonStyle
) {
  return new ButtonBuilder()
    .setCustomId(`ux:sign:${action}:${eventId}`)
    .setLabel(label)
    .setStyle(style);
}

/** These controls advertise an explicit durable event, never the guild's current pointer. */
export function eventSignupControls(eventId: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    button(eventId, "up", "Sign up", ButtonStyle.Success),
    button(eventId, "view", "My application", ButtonStyle.Secondary)
  );
}

export function applicationControls(eventId: string, editable: boolean) {
  return editable
    ? [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          button(eventId, "edit", "Edit application", ButtonStyle.Primary),
          button(eventId, "withdraw", "Withdraw", ButtonStyle.Danger)
        ),
      ]
    : [];
}

export function withdrawalControls(token: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    button(token, "confirm", "Confirm withdrawal", ButtonStyle.Danger),
    button(token, "cancel", "Cancel", ButtonStyle.Secondary)
  );
}
