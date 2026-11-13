import { describe, expect, test } from "bun:test";
import openai from "../../adapters/openai.lua" with { type: "text" };
import anthropic from "../../adapters/anthropic.lua" with { type: "text" };
import { LuaAdapter } from "./lua-adapter";
import { CompletionAccumulator, streamChat } from "./chat-provider";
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
