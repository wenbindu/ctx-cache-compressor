import { dirname, resolve } from "node:path";
import openai from "../../adapters/openai.lua" with { type: "text" };
import anthropic from "../../adapters/anthropic.lua" with { type: "text" };
import { LuaAdapter } from "./lua-adapter";
import { readSse } from "./sse";
import type { Delta, Message, Profile, RequestSpec, ToolCall } from "./provider-types";

type Loaded = { profile: Profile; script: string; fingerprint: string };
let current: Loaded | undefined;

async function readLimited(path: string, limit: number): Promise<string> {
  const file = Bun.file(path);
  if (file.size > limit) throw new Error("provider file exceeds size limit");
  const text = await file.text();
  if (new TextEncoder().encode(text).length > limit) throw new Error("provider file exceeds size limit");
  return text;
}

/** The same CHAT_* settings work with or without a JSON profile. */
export function applyChatEnvironment(base: Profile): Profile {
  const profile = { ...base, options: { ...base.options } };
  const value = (name: string) => Bun.env[name]?.trim();
  profile.adapter = value("CHAT_ADAPTER") || profile.adapter;
  profile.base_url = value("CHAT_BASE_URL") || profile.base_url;
  profile.options.model = value("CHAT_MODEL") || profile.options.model;
  const maxTokens = value("CHAT_MAX_TOKENS");
  if (maxTokens) {
    if (!/^[0-9]+$/.test(maxTokens) || !Number.isSafeInteger(Number(maxTokens)) || Number(maxTokens) < 1)
      throw new Error("CHAT_MAX_TOKENS must be a positive integer");
    profile.options.max_output_tokens = Number(maxTokens);
  }
  const temperature = value("CHAT_TEMPERATURE");
  if (temperature) {
    const n = Number(temperature);
    if (!Number.isFinite(n) || n < 0 || n > 2)
      throw new Error("CHAT_TEMPERATURE must be a finite number between 0 and 2");
    profile.options.temperature = n;
  }
  if (value("CHAT_API_KEY")) {
    profile.credential_env = "CHAT_API_KEY";
    delete profile.credential_file;
  }
  return profile;
}

export async function loadChatProvider(path = Bun.env.PLAYGROUND_CHAT_PROVIDER_FILE): Promise<Loaded> {
  try {
    const text = path ? await readLimited(path, 64 * 1024) : JSON.stringify({
      adapter: "openai", base_url: "https://api.deepseek.com",
      credential_env: "CHAT_API_KEY", options: {
        model: "deepseek-v4-flash", max_output_tokens: 4096, temperature: 0.7,
      },
    });
    let profile = JSON.parse(text) as Profile;
    if (!profile || typeof profile !== "object" || Array.isArray(profile)
      || Object.keys(profile).some(key => !["adapter", "base_url", "credential_env", "credential_file", "options"].includes(key))
      || typeof profile.adapter !== "string" || !profile.adapter.trim()
      || typeof profile.base_url !== "string"
      || (profile.credential_env != null && typeof profile.credential_env !== "string")
      || (profile.credential_file != null && typeof profile.credential_file !== "string"))
      throw new Error("invalid provider profile");
    profile = applyChatEnvironment(profile);
    const url = new URL(profile.base_url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error("invalid provider base_url");
    if (profile.credential_env && profile.credential_file) throw new Error("choose one credential source");
    if (typeof profile.options?.model !== "string" || !profile.options.model.trim()
      || !Number.isSafeInteger(profile.options.max_output_tokens) || profile.options.max_output_tokens <= 0
      || (profile.options.temperature != null && (typeof profile.options.temperature !== "number" || !Number.isFinite(profile.options.temperature) || profile.options.temperature < 0 || profile.options.temperature > 2)))
      throw new Error("model and positive max_output_tokens are required");
    const parent = path ? dirname(resolve(path)) : process.cwd();
    const script = profile.adapter === "openai" ? openai : profile.adapter === "anthropic" ? anthropic
      : await readLimited(resolve(parent, profile.adapter), 64 * 1024);
    if (profile.credential_file) profile.credential_file = resolve(parent, profile.credential_file);
    const fingerprint = `${path ?? "env"}\n${JSON.stringify(profile)}\n${script}`;
    if (current?.fingerprint === fingerprint) return current;
    const adapter = new LuaAdapter(script);
    try {
      validateSpec(adapter.call<RequestSpec>("build_request", { messages: [{ role: "user", content: "validation" }], stream: true }, profile.options));
    } finally { adapter.close(); }
    current = { profile, script, fingerprint };
    return current;
  } catch (error) {
    if (current) { console.warn("chat provider reload rejected; using last valid version"); return current; }
    throw error;
  }
}

function validateSpec(spec: RequestSpec): void {
  if (typeof spec?.path !== "string" || !spec.path.startsWith("/") || spec.path.startsWith("//") || /[\\#]/.test(spec.path))
    throw new Error("adapter must return a relative HTTP path");
  if (new TextEncoder().encode(JSON.stringify(spec.body)).length > 4 * 1024 * 1024)
    throw new Error("provider request exceeds 4 MiB");
}

export async function chatProviderInfo() {
  const { profile } = await loadChatProvider();
  return { model: profile.options.model, adapter: profile.adapter, base_url: profile.base_url,
    credential_configured: profile.credential_file ? await Bun.file(profile.credential_file).exists()
      : profile.credential_env ? !!Bun.env[profile.credential_env] : false };
}

// Provider deltas can split text and tool arguments at arbitrary boundaries.
// Only complete() produces a message that may be committed to the context cache.
export class CompletionAccumulator {
  private text = "";
  private reasoning = "";
  private calls = new Map<number, ToolCall>();
  private finishReason: string | undefined;
  private done = false;
  private bytes = 0;

  add(delta: Delta): void {
    if (!delta || typeof delta !== "object") throw new Error("invalid stream delta");
    if (this.done) throw new Error("delta after stream end");
    this.bytes += new TextEncoder().encode(JSON.stringify(delta)).length;
    if (this.bytes > 2 * 1024 * 1024) throw new Error("completion exceeds size limit");
    if (delta.text != null) {
      if (typeof delta.text !== "string" || this.finishReason) throw new Error("invalid text delta");
      this.text += delta.text;
    }
    if (delta.reasoning != null) {
      if (typeof delta.reasoning !== "string" || this.finishReason) throw new Error("invalid reasoning delta");
      this.reasoning += delta.reasoning;
    }
    if (delta.tool_calls != null) {
      if (!Array.isArray(delta.tool_calls) || this.finishReason) throw new Error("invalid tool delta");
      for (const part of delta.tool_calls) {
        if (!Number.isInteger(part.index) || part.index < 0 || part.index > 127) throw new Error("invalid tool index");
        // The index identifies fragments before the provider has supplied a call ID.
        const call = this.calls.get(part.index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
        if (part.id != null) {
          if (typeof part.id !== "string" || (call.id && call.id !== part.id)) throw new Error("tool ID changed mid-stream");
          call.id = part.id;
        }
        if (part.type && part.type !== "function") throw new Error("unsupported tool type");
        for (const field of ["name", "arguments"] as const) {
          const value = part.function?.[field];
          if (value != null) {
            if (typeof value !== "string") throw new Error("invalid tool field");
            call.function[field] += value;
          }
        }
        this.calls.set(part.index, call);
      }
    }
    if (delta.finish_reason != null) {
      if (typeof delta.finish_reason !== "string" || (this.finishReason && this.finishReason !== delta.finish_reason)) throw new Error("invalid finish reason");
      this.finishReason = delta.finish_reason;
    }
    if (delta.done === true) this.done = true;
  }

  get ended(): boolean { return this.done; }

  complete(): Message {
    // EOF alone is not success: both the end marker and a normal finish reason are required.
    if (!this.done || !["stop", "tool_calls"].includes(this.finishReason ?? ""))
      throw new Error("stream was interrupted, truncated, or did not finish normally; retry continuation");
    const calls = [...this.calls.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value);
    if (!!calls.length !== (this.finishReason === "tool_calls")) throw new Error("tool finish reason mismatch");
    const ids = new Set<string>();
    for (const call of calls) {
      if (!call.id || !call.function.name || ids.has(call.id)) throw new Error("incomplete or duplicate tool call");
      ids.add(call.id);
      const args: unknown = JSON.parse(call.function.arguments);
      if (args === null || typeof args !== "object" || Array.isArray(args)) throw new Error("tool arguments must be a JSON object");
    }
    if (!this.text.trim() && !calls.length) throw new Error("empty completion");
    return { role: "assistant", content: this.text || null,
      ...(this.reasoning ? { reasoning_content: this.reasoning } : {}),
      ...(calls.length ? { tool_calls: calls } : {}) };
  }
}

export async function streamChat(
  messages: Message[], tools: unknown[] | undefined, signal: AbortSignal,
  onDelta: (delta: Delta) => void, provider?: Loaded,
): Promise<Message> {
  const loaded = provider ?? await loadChatProvider(); // Pin script/config for this complete stream.
  const adapter = new LuaAdapter(loaded.script);
  try {
    const input = { messages: messages.map((message) => ({ ...message,
      content: Array.isArray(message.content) ? message.content.map(p => p.text ?? "").join("\n") : message.content,
    })), stream: true, ...(tools ? { tools } : {}) };
    const spec = adapter.call<RequestSpec>("build_request", input, loaded.profile.options);
    validateSpec(spec);
    const headers = new Headers(spec.headers);
    headers.set("content-type", "application/json");
    if (spec.auth) {
      const key = loaded.profile.credential_file ? (await readLimited(loaded.profile.credential_file, 16 * 1024)).trim()
        : loaded.profile.credential_env ? Bun.env[loaded.profile.credential_env] : "";
      if ((loaded.profile.credential_file || loaded.profile.credential_env) && !key) throw new Error("chat provider credential is missing");
      if (key) headers.set(spec.auth.header, `${spec.auth.prefix ?? ""}${key}`);
    }
    const response = await fetch(`${loaded.profile.base_url.replace(/\/+$/, "")}${spec.path}`, {
      method: "POST", headers, body: JSON.stringify(spec.body), signal, redirect: "manual",
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`chat provider returned HTTP ${response.status}`); }
    if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
      await response.body?.cancel(); throw new Error("chat provider must return an SSE stream");
    }
    const accumulator = new CompletionAccumulator();
    for await (const event of readSse(response.body)) {
      signal.throwIfAborted();
      const delta = adapter.call<Delta>("parse_event", event.data === "[DONE]"
        ? { done: true, data: {} } : { name: event.event, data: JSON.parse(event.data) });
      accumulator.add(delta);
      onDelta(delta);
      if (accumulator.ended) break;
    }
    signal.throwIfAborted();
    return accumulator.complete();
  } finally { adapter.close(); }
}
