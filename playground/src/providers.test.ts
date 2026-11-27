import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolateChatEnvironment } from "../test/environment";
import { describe, expect, test } from "bun:test";
import openai from "../../adapters/openai.lua" with { type: "text" };
import anthropic from "../../adapters/anthropic.lua" with { type: "text" };
import { LuaAdapter } from "./lua-adapter";
import { applyChatEnvironment, loadChatProvider, CompletionAccumulator, streamChat } from "./chat-provider";
import { readSse } from "./sse";
import type { Delta, RequestSpec } from "./provider-types";

const options = { model: "test-model", max_output_tokens: 128, temperature: 0.2 };

describe("shared Lua adapters", () => {
  test("OpenAI request preserves tool schemas, empty objects and arrays", () => {
    const adapter = new LuaAdapter(openai);
    try {
      const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: { q: { enum: [null, "value"], default: null } }, required: [] } } }];
      const spec = adapter.call<RequestSpec>("build_request", { messages: [{ role: "user", content: "你好" }], tools, stream: true }, options);
      expect(spec.path).toBe("/chat/completions");
      expect(spec.body).toEqual({ model: "test-model", max_tokens: 128, temperature: 0.2, messages: [{ role: "user", content: "你好" }], tools, stream: true });
    } finally { adapter.close(); }
  });

  test("Anthropic converts system and completed tool messages", () => {
    const adapter = new LuaAdapter(anthropic);
    try {
      const spec = adapter.call<RequestSpec>("build_request", { stream: true, messages: [
        { role: "system", content: "new policy" }, { role: "user", content: "lookup" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "found" },
      ] }, options);
      const body = spec.body as any;
      expect(body.system).toEqual([{ type: "text", text: "new policy" }]);
      expect(body.messages[1].content[0].input).toEqual({});
      expect(body.messages[2].content[0].tool_use_id).toBe("c1");
    } finally { adapter.close(); }
  });

  test("restricted host and instruction budget", () => {
    expect(() => new LuaAdapter("while true do end")).toThrow();
    expect(() => new LuaAdapter("return io.open('anything')")).toThrow();
    const adapter = new LuaAdapter(openai.replace("local M =", "assert(os == nil and io == nil and package == nil and debug == nil and load == nil)\nlocal M ="));
    adapter.close();
  });
});

test("SSE parser handles fragmented UTF-8, CRLF, multiline data and comments", async () => {
  const bytes = new TextEncoder().encode(': heartbeat\r\nevent: chunk\r\ndata: {"text":\r\ndata: "你好"}\r\n\r\ndata: [DONE]\n\n');
  const body = new ReadableStream<Uint8Array>({ start(c) { for (const byte of bytes) c.enqueue(Uint8Array.of(byte)); c.close(); } });
  const events = [];
  for await (const event of readSse(body)) events.push(event);
  expect(events).toEqual([{ event: "chunk", data: '{"text":\n"你好"}' }, { event: "message", data: "[DONE]" }]);
});

test("tool argument deltas commit only after a complete, valid stream", () => {
  const accumulator = new CompletionAccumulator();
  accumulator.add({ tool_calls: [{ index: 0, id: "call-1", function: { name: "lookup", arguments: '{"q":' } }] });
  accumulator.add({ tool_calls: [{ index: 0, function: { arguments: '"rust"}' } }] });
  expect(() => accumulator.complete()).toThrow();
  accumulator.add({ finish_reason: "tool_calls" });
  accumulator.add({ done: true });
  expect(accumulator.complete().tool_calls?.[0].function.arguments).toBe('{"q":"rust"}');
});

test("truncation, missing completion markers and malformed tools never produce a message", () => {
  for (const deltas of [
    [{ text: "partial" }], [{ text: "partial" }, { done: true }],
    [{ text: "partial" }, { finish_reason: "length" }, { done: true }],
    [{ tool_calls: [{ index: 0, id: "c1", function: { name: "f", arguments: "{" } }] }, { finish_reason: "tool_calls" }, { done: true }],
  ] as Delta[][]) {
    const accumulator = new CompletionAccumulator();
    deltas.forEach(delta => accumulator.add(delta));
    expect(() => accumulator.complete()).toThrow();
  }
});

test("Anthropic streamed tool call uses the same normalized completion contract", () => {
  const adapter = new LuaAdapter(anthropic), accumulator = new CompletionAccumulator();
  try {
    for (const data of [
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "c1", name: "f", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" },
    ]) accumulator.add(adapter.call<Delta>("parse_event", { data }));
    expect(accumulator.complete().tool_calls?.[0].function.arguments).toBe("{}");
  } finally { adapter.close(); }
});

test("real HTTP stream yields deltas before completion", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hello","tool_calls":null},"finish_reason":null}]}\n\n'));
      void gate.then(() => { controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')); controller.close(); });
    },
  }), { headers: { "content-type": "text/event-stream" } }) });
  try {
    let sawDelta!: () => void;
    const first = new Promise<void>(resolve => { sawDelta = resolve; });
    const result = streamChat([{ role: "user", content: "hi" }], undefined, AbortSignal.timeout(2000), delta => { if (delta.text) sawDelta(); }, {
      script: openai, fingerprint: "test", profile: { adapter: "openai", base_url: upstream.url.href.replace(/\/$/, ""), options },
    });
    await first;
    release();
    expect((await result).content).toBe("hello");
  } finally { release(); upstream.stop(true); }
});

test("Anthropic zero-argument tools preserve their initial empty object", () => {
  const adapter = new LuaAdapter(anthropic), accumulator = new CompletionAccumulator();
  try {
    for (const data of [
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "empty", name: "ping", input: {} } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" },
    ]) accumulator.add(adapter.call<Delta>("parse_event", { data }));
    expect(accumulator.complete().tool_calls?.[0].function.arguments).toBe("{}");
  } finally { adapter.close(); }
});


test("CHAT environment controls URL, model, auth and generation with or without a profile", async () => {
  const restore = isolateChatEnvironment();
  const directory = await mkdtemp(join(tmpdir(), "chat-env-test-"));
  const upstream = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(request) {
    expect(new URL(request.url).pathname).toBe("/env/chat/completions");
    expect(request.headers.get("authorization")).toBe("Bearer env-chat-key");
    const body = await request.json() as any;
    expect(body.model).toBe("env-chat-model");
    expect(body.max_tokens).toBe(64);
    expect(body.temperature).toBe(0);
    return new Response('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {headers:{"content-type":"text/event-stream"}});
  }});
  try {
    Object.assign(Bun.env, {CHAT_ADAPTER:"openai",CHAT_BASE_URL:upstream.url.origin+"/env",CHAT_MODEL:"env-chat-model",CHAT_API_KEY:"env-chat-key",CHAT_MAX_TOKENS:"64",CHAT_TEMPERATURE:"0"});
    for (const withProfile of [false,true]) {
      if (withProfile) {
        const path = join(directory,"chat.json");
        await Bun.write(path,JSON.stringify({adapter:"anthropic",base_url:"https://example.invalid",credential_file:"missing-key-file",options:{model:"file-model",max_output_tokens:100,temperature:1}}));
        Bun.env.PLAYGROUND_CHAT_PROVIDER_FILE = path;
      }
      const result = await streamChat([{role:"user",content:"你好"}], undefined, AbortSignal.timeout(2000), () => {});
      expect(result.content).toBe("你好");
    }
    Bun.env.CHAT_MODEL = "changed-env-model";
    expect((await loadChatProvider()).profile.options.model).toBe("changed-env-model");
    // A returned profile pins its effective settings for an in-flight stream.
    const pinned = await loadChatProvider();
    Bun.env.CHAT_MODEL = "newer-env-model";
    expect((await loadChatProvider()).profile.options.model).toBe("newer-env-model");
    expect(pinned.profile.options.model).toBe("changed-env-model");
  } finally {upstream.stop(true);restore();await rm(directory,{recursive:true,force:true});}
});

test("CHAT numeric environment values validate and blank settings retain profile defaults", () => {
  const restore = isolateChatEnvironment();
  const profile = {adapter:"openai",base_url:"https://example.invalid",credential_file:"key.txt",options};
  try {
    for (const value of ["-1","1.5","abc"]) {
      Bun.env.CHAT_MAX_TOKENS = value;
      expect(() => applyChatEnvironment(profile)).toThrow("CHAT_MAX_TOKENS");
    }
    delete Bun.env.CHAT_MAX_TOKENS;
    for (const value of ["NaN","Infinity","-1","3","abc"]) {
      Bun.env.CHAT_TEMPERATURE = value;
      expect(() => applyChatEnvironment(profile)).toThrow("CHAT_TEMPERATURE");
    }
    delete Bun.env.CHAT_TEMPERATURE;
    Bun.env.CHAT_MODEL=" ";Bun.env.CHAT_API_KEY="";
    expect(applyChatEnvironment(profile)).toEqual(profile);
  } finally {restore();}
});
