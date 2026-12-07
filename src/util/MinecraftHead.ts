import sharp from "sharp";

/** Load a Minecraft head as a PNG, leaving fallback presentation to the caller. */
export async function loadMinecraftHead(
  identifier: string,
  size: number,
  headUrlTemplate: string,
  fetcher: typeof fetch = fetch,
  timeoutMs?: number
): Promise<Buffer | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const load = async () => {
    try {
      const url = headUrlTemplate
        .replace("{identifier}", encodeURIComponent(identifier))
        .replace("{size}", String(size));
      const response = await fetcher(url, { signal: controller.signal });
      if (!response.ok) return null;
      const arrayBuffer = await response.arrayBuffer();
      return await sharp(Buffer.from(arrayBuffer))
        .resize(size, size, { fit: "cover" })
        .png()
        .toBuffer();
    } catch {
      return null;
    }
  };

  if (timeoutMs === undefined) return load();

  try {
    return await Promise.race([
      load(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          resolve(null);
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
