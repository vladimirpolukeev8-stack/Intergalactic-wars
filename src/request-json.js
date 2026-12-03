/**
 * Read and parse a JSON request body with a hard byte limit.
 *
 * Content-Length is only an early rejection hint; the streamed byte count is
 * always enforced because the header may be absent or untrusted.
 */
export async function readJsonBody(request, maxBytes) {
  if (!request?.headers || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("Invalid JSON body reader arguments");
  }

  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    if (!/^[0-9]{1,15}$/.test(declaredLength)) {
      return { ok: false, status: 400, reason: "invalid_content_length" };
    }
    if (Number(declaredLength) > maxBytes) {
      return { ok: false, status: 413, reason: "payload_too_large" };
    }
  }

  if (!request.body) return { ok: false, status: 400, reason: "empty_body" };

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 400, reason: "invalid_body_chunk" };
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, reason: "payload_too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, reason: "body_read_failed" };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { ok: true, value: JSON.parse(text), bytes: total };
  } catch {
    return { ok: false, status: 400, reason: "invalid_json" };
  }
}
