import { beforeAll, afterAll, expect, test } from "bun:test";
import { isolateChatEnvironment } from "../test/environment";
import { startFixture } from "../test/fixture";
import { chatRoute, coreJson } from "./chat";
import { loadFiveTurns } from "./fixture";
import turns from "../../testdata/five-turns.json";
import { readSse } from "./sse";
import type { Context } from "./provider-types";

let fixture: Awaited<ReturnType<typeof startFixture>>;
let restoreEnvironment: () => void;
beforeAll(async () => {
  restoreEnvironment = isolateChatEnvironment();
  fixture = await startFixture();
  Bun.env.PLAYGROUND_CHAT_PROVIDER_FILE = fixture.chatFile;
});
afterAll(async () => {
  await fixture?.stop();
  restoreEnvironment?.();
});

async function chat(payload: unknown, onEvent?: (name: string, data: any) => Promise<void>, signal?: AbortSignal) {
  const response = await chatRoute(new Request("http://localhost/playground/chat", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal,
  }), fixture.base);
  const events: Array<{ name: string; data: any }> = [];
  for await (const event of readSse(response.body!)) {
    const data = JSON.parse(event.data); events.push({ name: event.event, data });
    await onEvent?.(event.event, data);
  }
  return events;
}

test("chat streams before committing and compression uses a different Go compression model", async () => {
  fixture.setMode("normal");
  let id = "";
  const events = await chat({ user_message: "a detailed user goal with several facts to preserve. ".repeat(20), system_prompt: "current policy" }, async (name, data) => {
    if (name === "context") id = data.session_id;
    if (name === "delta") {
      const context = await coreJson<Context>(fixture.base, `/sessions/${id}/context`);
      expect(context.messages.at(-1)?.role).toBe("user");
    }
  });
  expect(events.at(-1)?.name).toBe("complete");
  const complete = events.at(-1)!.data.context as Context;
  expect(complete.messages.at(-1)?.content).toBe("Hello 世界");
  await coreJson(fixture.base, `/sessions/${id}/compact`, { method: "POST" });
  for (let i = 0; i < 100; i++) {
    const context = await coreJson<Context>(fixture.base, `/sessions/${id}/context`);
    if (!context.is_compressing) { expect(context.messages.some(m => typeof m.content === "string" && m.content.startsWith("[CONTEXT SUMMARY]"))).toBe(true); break; }
    await Bun.sleep(20);
  }
  expect(fixture.requests.some(r => r.model === "chat-only" && r.stream === true)).toBe(true);
  expect(fixture.requests.some(r => r.model === "compression-only" && r.stream === false)).toBe(true);
  expect((await fetch(`${fixture.base}/demo/chat`, { method: "POST" })).status).toBe(404);
});

test("broken stream retains user message and continuation appends exactly one assistant", async () => {
  fixture.setMode("truncated");
  const broken = await chat({ user_message: "keep this user message" });
  const id = broken.find(e => e.name === "context")!.data.session_id;
  expect(broken.at(-1)?.name).toBe("error");
  expect((await coreJson<Context>(fixture.base, `/sessions/${id}/context`)).messages.map(m => m.role)).toEqual(["user"]);
  fixture.setMode("normal");
  const retried = await chat({ session_id: id, continue: true });
  expect(retried.at(-1)?.name).toBe("complete");
  expect(retried.at(-1)!.data.context.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
});

test("stale stream cannot overwrite a concurrent committed assistant", async () => {
  fixture.setMode("slow");
  let id = "", changed = false;
  const events = await chat({ user_message: "concurrent question" }, async (name, data) => {
    if (name === "context") id = data.session_id;
    if (name === "delta" && !changed) {
      changed = true;
      await coreJson(fixture.base, `/sessions/${id}/messages`, { method: "POST", body: JSON.stringify({ role: "assistant", content: "external answer" }) });
    }
  });
  expect(events.at(-1)?.name).toBe("error");
  const context = await coreJson<Context>(fixture.base, `/sessions/${id}/context`);
  expect(context.messages.at(-1)?.content).toBe("external answer");
  expect(context.messages.length).toBe(2);
});

test("cancellation does not commit partial text", async () => {
  fixture.setMode("slow");
  const abort = new AbortController();
  let id = "";
  await chat({ user_message: "cancelled question" }, async (name, data) => {
    if (name === "context") id = data.session_id;
    if (name === "delta") abort.abort();
  }, abort.signal);
  expect((await coreJson<Context>(fixture.base, `/sessions/${id}/context`)).messages.map(m => m.role)).toEqual(["user"]);
});

test("tool deltas commit only when complete; continuation preserves tool reasoning metadata", async () => {
  fixture.setMode("tool");
  const events = await chat({ user_message: "use lookup", tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }] });
  expect(events.at(-1)?.name).toBe("complete");
  const context = events.at(-1)!.data.context as Context;
  const call = context.messages.at(-1)!.tool_calls![0];
  expect(call.function.arguments).toBe('{"q":"Rust"}');
  expect(context.turn_count).toBe(0);
  await coreJson(fixture.base, `/sessions/${context.session_id}/messages`, { method: "POST", body: JSON.stringify({ role: "tool", tool_call_id: call.id, name: "lookup", content: "result" }) });
  fixture.setMode("normal");
  const continued = await chat({ session_id: context.session_id, continue: true });
  expect(continued.at(-1)?.name).toBe("complete");
  expect(fixture.requests.at(-1)!.messages.some((m: any) => m.reasoning_content === "provider continuation metadata")).toBe(true);
  expect(continued.at(-1)!.data.context.turn_count).toBe(1);
});

test("provider file reload changes model without restarting Go", async () => {
  await Bun.write(fixture.chatFile, JSON.stringify(fixture.profile("chat-reloaded")));
  fixture.setMode("normal");
  expect((await chat({ user_message: "reload check" })).at(-1)?.name).toBe("complete");
  expect(fixture.requests.at(-1)!.model).toBe("chat-reloaded");
  await Bun.write(fixture.chatFile, "invalid JSON");
  expect((await chat({ user_message: "last valid profile" })).at(-1)?.name).toBe("complete");
  expect(fixture.requests.at(-1)!.model).toBe("chat-reloaded");
});

test("compression pins the profile per job and retains the last valid reload", async () => {
  await Bun.write(fixture.compressionFile, JSON.stringify(fixture.profile("compress-one")));
  async function enqueue() {
    const { session_id: id } = await coreJson<{ session_id: string }>(fixture.base, "/sessions", { method: "POST", body: "{}" });
    for (const role of ["user", "assistant"]) await coreJson(fixture.base, `/sessions/${id}/messages`, {
      method: "POST", body: JSON.stringify({ role, content: "important fact and latest requirement. ".repeat(30) }),
    });
    await coreJson(fixture.base, `/sessions/${id}/compact`, { method: "POST" });
    return id;
  }
  async function completed(id: string): Promise<Context> {
    for (let i = 0; i < 150; i++) {
      const context = await coreJson<Context>(fixture.base, `/sessions/${id}/context`);
      if (!context.is_compressing) return context;
      await Bun.sleep(10);
    }
    throw new Error("compression did not finish");
  }
  const first = await enqueue();
  for (let i = 0; i < 100 && !fixture.requests.some(r => r.model === "compress-one"); i++) await Bun.sleep(5);
  expect(fixture.requests.some(r => r.model === "compress-one")).toBe(true);
  await Bun.write(fixture.compressionFile, JSON.stringify(fixture.profile("compress-two")));
  expect((await completed(first)).compressed_turns).toBe(1);
  expect((await completed(await enqueue())).compressed_turns).toBe(1);
  expect(fixture.requests.at(-1)!.model).toBe("compress-two");
  await Bun.write(fixture.compressionFile, "invalid JSON");
  expect((await completed(await enqueue())).compressed_turns).toBe(1);
  expect(fixture.requests.at(-1)!.model).toBe("compress-two");
});

test("five-turn Playground fixture captures every prompt and variable before manual compression", async () => {
  const id = await loadFiveTurns(<T>(path: string, init?: RequestInit) => coreJson<T>(fixture.base, path, init));
  const before = await coreJson<any>(fixture.base, `/sessions/${id}/context`);
  expect(before.turn_count).toBe(5);
  expect(before.auto_compress).toBe(false);
  expect(before.compressed_turns).toBe(0);
  for (let i = 0; i < 5; i++) {
    expect(before.turns[i].prompt).toBe(turns[i]!.prompt);
    expect(before.turns[i].variables).toEqual(turns[i]!.variables);
    expect(before.turns[i].messages.map((m: any) => m.content)).toEqual([turns[i]!.user, turns[i]!.assistant]);
  }
  await coreJson(fixture.base, `/sessions/${id}/compact`, {method: "POST"});
  let after: any;
  for (let i = 0; i < 150; i++) {
    after = await coreJson<any>(fixture.base, `/sessions/${id}/context`);
    if (!after.is_compressing) break;
    await Bun.sleep(10);
  }
  expect(after.is_compressing).toBe(false);
  expect(after.compressed_turns).toBe(5);
  expect(after.context_version).toBe(before.context_version);
  expect(after.system_prompt).toBe(turns[4]!.prompt);
  for (let i = 0; i < 5; i++) {
    expect(after.compressed_memory[i].id).toBe(i + 1);
    expect(after.compressed_memory[i].variables).toEqual(turns[i]!.variables);
    expect(after.compressed_memory[i].prompt_summary).toBe(turns[i]!.prompt.split(/[。.!！?？]/)[0]);
  }
  expect(after.last_compression_evaluation.output_bytes).toBeLessThan(after.last_compression_evaluation.input_bytes);
  expect(after.last_compression_evaluation.duration_ms).toBeGreaterThan(0);
});

test("chat sends turn variables to the Go cache and chat model", async () => {
  fixture.setMode("normal");
  const result = await chat({user_message: "use these values", system_prompt: "current instructions", variables: {value: 42, active: true}});
  const context = result.at(-1)!.data.context;
  expect(context.turns[0].variables).toEqual({value: 42, active: true});
  expect(fixture.requests.at(-1)!.messages.some((m: any) => typeof m.content === "string" && m.content.includes('"value":42'))).toBe(true);
});
