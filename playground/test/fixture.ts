import { fixtureEnvironment } from "./environment";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Local, credential-free upstream + real Go process. Never calls an external model. */
export async function startFixture(options: { keepRecentTurns?: number; everyNTurns?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "ctx-lua-test-"));
  let mode: "normal" | "truncated" | "tool" | "slow" = "normal";
  const requests: Array<Record<string, any>> = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const payload = await request.json() as Record<string, any>;
    requests.push(payload);
    if (!payload.stream) {
      await Bun.sleep(80);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ turns: JSON.parse(payload.messages.at(-1).content).turns.map((t: any) => ({ id: t.id, prompt_summary: t.prompt ? t.prompt.split(/[。.!！?？]/)[0] : "", summary: `第${t.id}轮：${t.messages[0].content.split(/[。！!？?]/)[0]}。` })) }) }, finish_reason: "stop" }] });
    }
    const selectedMode = mode;
    let cancelled = false;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (data: unknown) => { if (!cancelled) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [data] })}\n\n`)); };
        void (async () => {
          if (selectedMode === "tool") {
            send({ delta: { reasoning_content: "provider continuation metadata", tool_calls: [{ index: 0, id: "call-test", type: "function", function: { name: "lookup", arguments: '{"q":' } }] } });
            await Bun.sleep(30);
            send({ delta: { tool_calls: [{ index: 0, function: { arguments: '"Rust"}' } }] } });
            send({ delta: {}, finish_reason: "tool_calls" });
          } else {
            send({ delta: { content: "Hello " } });
            await Bun.sleep(selectedMode === "slow" ? 500 : 50);
            send({ delta: { content: "世界" } });
            if (selectedMode !== "truncated") send({ delta: {}, finish_reason: "stop" });
          }
          if (!cancelled) {
            if (selectedMode !== "truncated") controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
            controller.close();
          }
        })();
      }, cancel() { cancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } });
  } });
  const compressionFile = join(directory, "compression.json"), chatFile = join(directory, "chat.json");
  const profile = (model: string) => ({ adapter: "openai", base_url: upstream.url.href.replace(/\/$/, ""), options: { model, max_output_tokens: 128 } });
  await Bun.write(compressionFile, JSON.stringify(profile("compression-only")));
  await Bun.write(chatFile, JSON.stringify(profile("chat-only")));
  const config = join(directory, "config.json");
  await Bun.write(config, JSON.stringify({ server: { host: "127.0.0.1", port: 0 }, compression: { provider_file: compressionFile, every_n_turns: options.everyNTurns ?? 100, keep_recent_turns: options.keepRecentTurns ?? 0, max_retries: 0 } }));
  const root = resolve(import.meta.dir, "../..");
  const core = Bun.spawn([join(root, "dist/bin/ctx-cache-compressor"), "--config", config], {
    cwd: root, env: { ...fixtureEnvironment(), CTX_CACHE_COMPRESSOR__SERVER__PORT: "0", CTX_CACHE_COMPRESSOR__COMPRESSION__PROVIDER_FILE: compressionFile },
    stdout: "pipe", stderr: "pipe",
  });
  const startupTimeout = setTimeout(() => core.kill(), 8000);
  const reader = core.stdout.getReader();
  let log = "", base = "";
  try {
    while (!base) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`Go test server failed to start: ${await new Response(core.stderr).text()}`);
      log += new TextDecoder().decode(chunk.value);
      for (const line of log.split("\n").filter(Boolean)) {
        try { const entry = JSON.parse(line); if (entry.address) base = `http://${entry.address}`; } catch { /* incomplete log line */ }
      }
    }
  } catch (error) { upstream.stop(true); core.kill(); await core.exited; await rm(directory, { recursive: true, force: true }); throw error; }
  finally { clearTimeout(startupTimeout); reader.releaseLock(); }
  return {
    base, chatFile, compressionFile, requests, directory, profile,
    setMode(value: typeof mode) { mode = value; },
    async stop() { upstream.stop(true); core.kill(); await core.exited; await rm(directory, { recursive: true, force: true }); },
  };
}

if (import.meta.main) {
  const fixture = await startFixture({ keepRecentTurns: 2, everyNTurns: 5 });
  const playground = Bun.spawn([resolve(import.meta.dir, "../../dist/bin/ctx-cache-playground")], {
    cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "inherit",
    env: { ...fixtureEnvironment(), PLAYGROUND_HOST: "127.0.0.1", CORE_BASE_URL: fixture.base, PLAYGROUND_PORT: "3317", PLAYGROUND_CHAT_PROVIDER_FILE: fixture.chatFile },
  });
  console.log(JSON.stringify({ playground: "http://127.0.0.1:3317", core: fixture.base }));
  const stop = async () => { playground.kill(); await playground.exited; await fixture.stop(); process.exit(0); };
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
}
