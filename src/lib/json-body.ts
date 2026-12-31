// Bound the bytes retained even when the length header is absent or inaccurate.
export async function readJsonBody(
  request: Request,
  maxBytes: number,
  errors: { invalid: Error; tooLarge: Error; unsupported: Error }
): Promise<unknown> {
  if (Number(request.headers.get("content-length")) > maxBytes) throw errors.tooLarge;
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw errors.unsupported;
  }
  if (!request.body || request.body.locked) throw errors.invalid;

  const reader = request.body.getReader();
  const buffer = new Uint8Array(maxBytes);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        void reader.cancel().catch(() => {});
        throw errors.tooLarge;
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
    return JSON.parse(text, (key, value: unknown) => {
      // JSON escapes can still produce strings PostgreSQL text and jsonb cannot store.
      const invalidText = /[\u0000\p{Cs}]/u;
      if (invalidText.test(key) || (typeof value === "string" && invalidText.test(value))) throw errors.invalid;
      return value;
    });
  } catch (error) {
    throw error === errors.tooLarge ? errors.tooLarge : errors.invalid;
  } finally {
    reader.releaseLock();
  }
}
