/** Event announcements and command summaries must never be Friendly War evidence. */
export function isEventGameMessage(message: {
  embeds: readonly {
    title?: string | null;
    url?: string | null;
    footer?: { text?: string } | null;
  }[];
  content?: string;
  interaction?: { commandName?: string } | null;
}): boolean {
  return (
    ["event-game", "event"].includes(message.interaction?.commandName ?? "") ||
    /^#\d+\s*•\s*(?:PRACTICE|OFFICIAL)\s*•/i.test(message.content ?? "") ||
    /^\*\*(?:Practice|Official) game #\d+(?:\s|\*|$)/i.test(
      message.content ?? ""
    ) ||
    message.embeds.some(
      (embed) =>
        /^EVENT_GAME:v1:/.test(embed.footer?.text ?? "") ||
        /#event-game-[a-f0-9]{64}$/.test(embed.url ?? "") ||
        /^(?:🎉 |✅ |⚠️ )?(?:Practice|Official) game #\d+(?:\s|$)/i.test(
          embed.title ?? ""
        )
    )
  );
}
