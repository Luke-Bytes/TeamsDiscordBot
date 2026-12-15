import { OverwriteType, PermissionFlagsBits as P } from "discord.js";
import { eventService } from "../../src/logic/EventService";
import { DiscordResources } from "./discordResources";

export async function discordPresentationFixture(
  resources: DiscordResources,
  application = false
) {
  const guild = resources.guild;
  const actor = guild.client.user!.id;
  const categoryId = await resources.category();
  const overwrites = [
    { id: guild.id, type: OverwriteType.Role, allow: 0n, deny: P.ViewChannel },
    {
      id: actor,
      type: OverwriteType.Member,
      allow:
        P.ViewChannel |
        P.SendMessages |
        P.ReadMessageHistory |
        P.Connect |
        P.Speak,
      deny: 0n,
    },
  ];
  const textId = await resources.create({
    guild,
    resource: "text",
    name: "synthetic-presentation",
    reason: resources.ledger.run + "-presentation-text",
    parentId: categoryId,
    overwrites,
  });
  await resources.create({
    guild,
    resource: "voice",
    name: "synthetic-presentation-voice",
    reason: resources.ledger.run + "-presentation-voice",
    parentId: categoryId,
    overwrites,
  });
  let event = await eventService.create(guild.id, actor, {
    title: "Synthetic presentation event",
    description: "Synthetic test event",
    terms: "Synthetic terms",
    ...(application ? { capacity: 4 } : {}),
  });
  event = await eventService.setQuestions(guild.id, event.id, [
    {
      id: "test-answer",
      label: "Synthetic question",
      type: "LONG_TEXT",
      required: true,
    },
    ...(application
      ? [
          {
            id: "test-choice",
            label: "Synthetic draft preference",
            type: "SINGLE_CHOICE" as const,
            required: true,
            options: ["Red", "Blue"],
          },
          {
            id: "test-private",
            label: "Synthetic private notes",
            type: "SHORT_TEXT" as const,
            required: false,
          },
        ]
      : []),
  ]);
  event = await eventService.open(guild.id, event.id);
  return { event, text: await resources.text(textId), categoryId };
}
