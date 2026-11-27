import { chatProviderInfo, streamChat } from "./chat-provider";
import { encodeSse } from "./sse";
import type { Context, Message } from "./provider-types";

// This guards streams in this Playground process; Go's version check also covers other writers.
const inFlight = new Set<string>();

export async function coreJson<T>(base: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json" }, redirect: "manual" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? `context service returned HTTP ${response.status}`);
  }
  return await response.json() as T;
}

export async function playgroundConfig(base: string): Promise<Response> {
  const [chat, info] = await Promise.all([chatProviderInfo(), coreJson<Record<string, unknown>>(base, "/info")]);
  return Response.json({ chat, compression: info.compression, default_system_prompt: "You are a concise assistant.", recommended_poll_interval_ms: 1500 });
}

export async function chatRoute(request: Request, base: string): Promise<Response> {
  const payload = await request.json() as { session_id?: string; user_message?: string; system_prompt?: string; variables?: Record<string, unknown>; tools?: unknown[]; continue?: boolean };
  if (payload.session_id != null && (typeof payload.session_id !== "string" || !payload.session_id.trim())) throw new Error("invalid session_id");
  if (payload.system_prompt != null && typeof payload.system_prompt !== "string") throw new Error("invalid system_prompt");
  if (payload.variables != null && (typeof payload.variables !== "object" || Array.isArray(payload.variables))) throw new Error("variables must be a JSON object");
  if (payload.tools != null && (!Array.isArray(payload.tools) || payload.tools.length > 64)) throw new Error("invalid tools");
  if (payload.continue) {
    if (!payload.session_id || payload.user_message) throw new Error("continuation requires an existing session and no new user message");
  } else if (typeof payload.user_message !== "string" || !payload.user_message.trim()) throw new Error("user_message is required");
  if (inFlight.size >= 8) return Response.json({ error: "too many chat streams" }, { status: 503 });
  const key = payload.session_id ?? crypto.randomUUID();
  if (inFlight.has(key)) return Response.json({ error: "a chat stream is already running for this session" }, { status: 409 });
  inFlight.add(key);
  const abort = new AbortController();
  const signal = AbortSignal.any([request.signal, abort.signal, AbortSignal.timeout(120_000)]);
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      function emit(event: string, data: unknown) {
        if (!cancelled) controller.enqueue(encodeSse(event, data));
      }
      const heartbeat = setInterval(() => { if (!cancelled) controller.enqueue(new TextEncoder().encode(": heartbeat\n\n")); }, 10_000);
      void (async () => {
        let sessionId = payload.session_id;
        try {
          signal.throwIfAborted();
          if (!sessionId) {
            const created = await coreJson<{ session_id: string }>(base, "/sessions", {
              method: "POST", body: JSON.stringify({}), signal,
            });
            sessionId = created.session_id;
          }
          const path = `/sessions/${encodeURIComponent(sessionId)}`;
          let context = await coreJson<Context>(base, `${path}/context`, { signal });
          if (!payload.continue) {
            // Save the user input before calling the model so an interrupted reply can be retried.
            await coreJson(base, `${path}/messages`, { method: "POST", signal, body: JSON.stringify({
              role: "user", content: payload.user_message, system_prompt: payload.system_prompt, variables: payload.variables,
              expected_version: context.context_version,
            }) });
            context = await coreJson<Context>(base, `${path}/context`, { signal });
          }
          emit("context", { session_id: sessionId, context });
          const last = context.messages.at(-1);
          if (!last || !["user", "tool"].includes(last.role)) throw new Error("context is not awaiting an assistant; fetch before retrying");
          const resolved = new Set(context.messages.filter(m => m.role === "tool").map(m => m.tool_call_id));
          if (context.messages.flatMap(m => m.tool_calls ?? []).some(call => !resolved.has(call.id)))
            throw new Error("submit every pending tool result before continuing");
          const assistant: Message = await streamChat(context.messages, payload.tools, signal, delta => {
            // Reasoning is retained for protocol continuation, but never exposed as a UI transcript.
            if (delta.text) emit("delta", { text: delta.text });
            if (delta.tool_calls) emit("tool_delta", { tool_calls: delta.tool_calls });
          });
          signal.throwIfAborted();
          // Deltas are only a preview. Commit one validated reply against the input's version.
          await coreJson(base, `${path}/messages`, { method: "POST", signal, body: JSON.stringify({
            ...assistant, expected_version: context.context_version,
          }) });
          const committed = await coreJson<Context>(base, `${path}/context`, { signal });
          emit("complete", { session_id: sessionId, context: committed });
        } catch (error) {
          if (!cancelled) emit("error", { session_id: sessionId,
            error: signal.aborted ? "chat cancelled or timed out; fetch context before continuing" : error instanceof Error ? error.message : "chat failed" });
        } finally {
          clearInterval(heartbeat);
          inFlight.delete(key);
          if (!cancelled) controller.close();
        }
      })();
    },
    cancel() { cancelled = true; abort.abort(); },
  });
  return new Response(body, { headers: {
    "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no",
  } });
}
