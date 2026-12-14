import {
  TextChannel,
  EmbedBuilder,
  APIEmbed,
  APIActionRowComponent,
  APIMessageActionRowComponent,
  ComponentType,
} from "discord.js";
import { isUnknownMessage } from "../../util/DiscordFailures";

export type FeedPayload = {
  embeds: EmbedBuilder[];
  /** Omit for legacy embed-only feeds; [] explicitly removes owned controls. */
  components?: APIActionRowComponent<APIMessageActionRowComponent>[];
};

type FeedUpdate = () => Promise<EmbedBuilder | FeedPayload | null>;

type FeedMessage = {
  id?: string;
  type: string;
  updateFn: FeedUpdate;
  /** Last successful Discord publication; scoped to this in-memory feed entry. */
  published?: string;
};

type FeedRun = { interval: NodeJS.Timeout; update: () => Promise<void> };

// Compare author-controlled content, not Discord-generated type, proxy URLs,
// image dimensions or the optional inline flag's representation.
function comparableEmbed(embed: APIEmbed): string {
  return JSON.stringify({
    title: embed.title,
    description: embed.description,
    url: embed.url,
    color: embed.color,
    timestamp: embed.timestamp ? Date.parse(embed.timestamp) : undefined,
    author: embed.author && {
      name: embed.author.name,
      url: embed.author.url,
      icon_url: embed.author.icon_url,
    },
    footer: embed.footer && {
      text: embed.footer.text,
      icon_url: embed.footer.icon_url,
    },
    image: embed.image?.url,
    thumbnail: embed.thumbnail?.url,
    fields: (embed.fields ?? []).map(({ name, value, inline }) => ({
      name,
      value,
      inline: inline ?? false,
    })),
  });
}

function comparableComponents(
  rows: APIActionRowComponent<APIMessageActionRowComponent>[]
) {
  return rows.map((row) =>
    row.components.map((component) => {
      const common = {
        type: component.type,
        disabled: component.disabled ?? false,
        customId: "custom_id" in component ? component.custom_id : undefined,
      };
      if (component.type === ComponentType.Button) {
        const emoji = "emoji" in component ? component.emoji : undefined;
        return {
          ...common,
          style: component.style,
          label: "label" in component ? component.label : undefined,
          url: "url" in component ? component.url : undefined,
          sku: "sku_id" in component ? component.sku_id : undefined,
          emoji: emoji && {
            id: emoji.id ?? undefined,
            name: emoji.id ? undefined : emoji.name,
          },
        };
      }
      return {
        ...common,
        placeholder: component.placeholder,
        min: component.min_values ?? 1,
        max: component.max_values ?? 1,
        options:
          component.type === ComponentType.StringSelect
            ? component.options.map((option) => ({
                label: option.label,
                value: option.value,
                description: option.description,
                default: option.default ?? false,
                emoji: option.emoji && {
                  id: option.emoji.id ?? undefined,
                  name: option.emoji.id ? undefined : option.emoji.name,
                },
              }))
            : undefined,
        defaults:
          "default_values" in component ? (component.default_values ?? []) : [],
        channelTypes:
          "channel_types" in component ? component.channel_types : undefined,
      };
    })
  );
}

function comparablePayload(
  embeds: APIEmbed[],
  components?: APIActionRowComponent<APIMessageActionRowComponent>[]
): string {
  return JSON.stringify({
    embeds: embeds.map(comparableEmbed),
    components: components && comparableComponents(components),
  });
}

class GameFeed {
  private readonly feedMessages: Map<string, FeedMessage[]> = new Map();
  private readonly updateIntervals = new Map<string, FeedRun>();
  private readonly managedChannels: Set<string> = new Set();
  private readonly updatesInFlight = new Set<string>();
  private readonly pendingStarts = new Map<string, FeedRun>();

  async startFeed(channel: TextChannel): Promise<void> {
    if (this.updateIntervals.has(channel.id)) return;
    this.managedChannels.add(channel.id);

    const isCurrent = () => this.updateIntervals.get(channel.id) === run;
    const update = async () => {
      if (!isCurrent() || this.updatesInFlight.has(channel.id)) return;
      this.updatesInFlight.add(channel.id);
      try {
        const feedData = this.feedMessages.get(channel.id);
        if (!feedData) return;

        // Sequential processing keeps newly published feed messages in order.
        for (const feed of feedData) {
          const isActive = () =>
            isCurrent() && this.feedMessages.get(channel.id)?.includes(feed);
          if (!isCurrent()) break;
          if (!isActive()) continue;
          try {
            const rendered = await feed.updateFn();
            if (!isActive() || !rendered) continue;
            const payload: FeedPayload =
              rendered instanceof EmbedBuilder
                ? { embeds: [rendered] }
                : rendered;
            const content = comparablePayload(
              payload.embeds.map((embed) => embed.toJSON()),
              payload.components
            );
            if (feed.id) {
              try {
                if (feed.published === content) {
                  // Verify existence and content even when the local cache is stale.
                  const message = await channel.messages.fetch({
                    message: feed.id,
                    force: true,
                  });
                  if (!isActive()) continue;
                  if (
                    comparablePayload(
                      message.embeds.map((embed) => embed.toJSON()),
                      payload.components === undefined
                        ? undefined
                        : (message.components ?? []).map((row) => row.toJSON())
                    ) === content
                  )
                    continue;
                }
                // Editing by ID verifies existence without a preceding GET
                // when our generated content changed.
                await channel.messages.edit(feed.id, payload);
                if (isActive()) feed.published = content;
                continue;
              } catch (error) {
                // Only Discord's explicit Unknown Message proves deletion.
                if (!isUnknownMessage(error)) throw error;
              }
            }
            if (!isActive()) continue;
            feed.id = undefined;
            feed.published = undefined;
            const newMessage = await channel.send(payload);
            if (isActive()) {
              feed.id = newMessage.id;
              feed.published = content;
            } else {
              // Stop or removal occurred while Discord was sending.
              await newMessage
                .delete()
                .catch((error) =>
                  console.error(
                    "Failed to remove stopped game-feed message:",
                    error
                  )
                );
            }
          } catch (error) {
            // One unavailable message must not starve the other feed entries.
            console.error(
              `Game-feed update failed channel=${channel.id} type=${feed.type}:`,
              error
            );
          }
        }
      } finally {
        this.updatesInFlight.delete(channel.id);
        const pending = this.pendingStarts.get(channel.id);
        this.pendingStarts.delete(channel.id);
        if (pending && this.updateIntervals.get(channel.id) === pending) {
          // A replacement run was waiting for this run (including orphan cleanup).
          await pending.update();
        }
      }
    };
    const run: FeedRun = {
      interval: setInterval(() => {
        void update();
      }, 20000),
      update,
    };
    this.updateIntervals.set(channel.id, run);

    if (this.updatesInFlight.has(channel.id)) {
      // Do not block lifecycle operations on a stopped generation's Discord I/O.
      this.pendingStarts.set(channel.id, run);
    } else {
      await update();
    }
  }

  stopFeed(channel: TextChannel): void {
    this.stopChannel(channel.id);
  }

  private stopChannel(channelId: string): void {
    const run = this.updateIntervals.get(channelId);
    if (run) clearInterval(run.interval);
    this.updateIntervals.delete(channelId);
    this.pendingStarts.delete(channelId);
    this.feedMessages.delete(channelId);
    this.managedChannels.delete(channelId);
  }

  addFeedMessage(
    channel: TextChannel,
    type: string,
    updateFn: FeedUpdate,
    /** Existing IDs must be verified as owned by this feed before registration. */
    id?: string
  ): void {
    const feedData = this.feedMessages.get(channel.id) || [];
    feedData.push({ type, updateFn, id });
    this.feedMessages.set(channel.id, feedData);
  }

  removeFeedMessage(channel: TextChannel, type: string): void {
    const feedData = this.feedMessages.get(channel.id);
    if (!feedData) return;

    const updatedData = feedData.filter((feed) => feed.type !== type);
    this.feedMessages.set(channel.id, updatedData);
  }

  removeAllFeedMessages(): void {
    for (const channelId of this.managedChannels) {
      console.log(`Removing managed channel: ${channelId}`);
      this.stopChannel(channelId);
    }
    console.log("Removed all feed message updaters.");
  }
}

export const gameFeed = new GameFeed();
