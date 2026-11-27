export type SseEvent = { event: string; data: string };

/** Incremental SSE framing, including split UTF-8, CR/LF/CRLF and multiline data. */
export async function* readSse(body: ReadableStream<Uint8Array>, limit = 2 * 1024 * 1024, frameLimit = 256 * 1024): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let line = "", event = "message", data: string[] = [], cr = false, size = 0, frameSize = 0;
  const ready: SseEvent[] = [];
  function finishLine() {
    if (line === "") {
      if (data.length) ready.push({ event, data: data.join("\n") });
      data = []; event = "message"; frameSize = 0;
    } else if (!line.startsWith(":")) {
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") data.push(value);
      if (field === "event") event = value;
    }
    line = "";
  }
  try {
    while (true) {
      const chunk = await reader.read();
      size += chunk.value?.byteLength ?? 0;
      if (size > limit) throw new Error("stream exceeds byte limit");
      const text = decoder.decode(chunk.value, { stream: !chunk.done });
      for (const char of text) {
        // Carry CR across chunks so a split CRLF does not become two line endings.
        if (cr && char === "\n") { cr = false; continue; }
        cr = false;
        if (++frameSize > frameLimit) throw new Error("SSE frame exceeds limit");
        if (char === "\r" || char === "\n") { finishLine(); cr = char === "\r"; }
        else line += char;
      }
      while (ready.length) yield ready.shift()!;
      if (chunk.done) break;
    }
    // An unterminated final frame is not a completion marker.
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function encodeSse(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
