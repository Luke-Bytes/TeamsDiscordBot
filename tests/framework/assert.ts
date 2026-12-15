import { recordTestFailure } from "./test";

/** Validate serialized payloads at the controlled Discord transport boundary. */
export function assertDiscordMessagePayload(payload: any) {
  if (typeof payload === "string") {
    assert(payload.length <= 2000, "Discord message content limit");
    return;
  }
  if (!payload) return;
  const length = (value: string | undefined) => value?.length ?? 0;
  const json = (value: any) => value.toJSON?.() ?? value;
  assert(length(payload.content) <= 2000, "Discord message content limit");
  const embeds = (payload.embeds ?? []).map(json);
  assert(embeds.length <= 10, "Discord embed count limit");
  let aggregate = 0;
  for (const embed of embeds) {
    const fields = embed.fields ?? [];
    assert(fields.length <= 25, "Discord embed field count limit");
    assert(
      length(embed.title) <= 256 && length(embed.description) <= 4096,
      "Discord embed heading and description limits"
    );
    assert(
      length(embed.author?.name) <= 256 && length(embed.footer?.text) <= 2048,
      "Discord embed author and footer limits"
    );
    aggregate +=
      length(embed.title) +
      length(embed.description) +
      length(embed.author?.name) +
      length(embed.footer?.text);
    for (const field of fields) {
      assert(
        length(field.name) <= 256 && length(field.value) <= 1024,
        "Discord embed field limits"
      );
      aggregate += length(field.name) + length(field.value);
    }
  }
  assert(aggregate <= 6000, "Discord aggregate embed limit");
  const rows = (payload.components ?? []).map(json);
  assert(rows.length <= 5, "Discord action row limit");
  for (const row of rows) {
    const children = row.components ?? [];
    assert(
      children.length >= 1 && children.length <= 5,
      "Discord action row size"
    );
    for (const child of children) {
      assert(length(child.custom_id) <= 100, "Discord custom ID limit");
      if (child.type === 2) {
        assert(
          children.every((c: any) => c.type === 2),
          "Button row contains only buttons"
        );
        assert(
          length(child.label) <= 80 && (!!child.label || !!child.emoji),
          "Readable button label"
        );
      } else {
        assert(children.length === 1, "One select or modal input per row");
        if (child.type === 3) {
          assert(
            child.options.length >= 1 && child.options.length <= 25,
            "Discord string-select option limit"
          );
          for (const option of child.options) {
            assert(
              length(option.label) > 0 &&
                length(option.label) <= 100 &&
                length(option.value) <= 100 &&
                length(option.description) <= 100,
              "Discord select option text limits"
            );
          }
        }
      }
    }
  }
}

function fail(message: string): never {
  const error = new Error(message);
  recordTestFailure(error);
  throw error;
}

export function assert(condition: any, message: string) {
  if (!condition) {
    fail(`Assertion failed: ${message}`);
  }
}

export function assertEqual<T>(a: T, b: T, message: string) {
  if (a !== b) {
    fail(`Assertion failed: ${message}. Expected ${b}, got ${a}`);
  }
}
