/** Explicit opt-in: uses the running service's configured (potentially paid) provider. */
import { loadFiveTurns } from "../src/fixture";
import turns from "../../testdata/five-turns.json";
import { coreJson } from "../src/chat";
import { deepStrictEqual, equal, ok } from "node:assert/strict";

async function main() {
const base = Bun.env.CORE_BASE_URL || "http://127.0.0.1:8013";
const request = <T>(path: string, init?: RequestInit) => coreJson<T>(base, path, init);
const id = await loadFiveTurns(request);
const started = performance.now();
try {
  const before = await request<any>(`/sessions/${id}/context`);
  await request(`/sessions/${id}/compact`, {method: "POST"});
  let context: any;
  do {
    await Bun.sleep(100);
    context = await request<any>(`/sessions/${id}/context`);
  } while (context.is_compressing && performance.now() - started < 120_000);
  if (context.is_compressing) throw new Error("compression did not finish within 120 seconds");
  if (context.last_compression_error) throw new Error(context.last_compression_error);
  ok(context.compressed_turns > 0, "no turns eligible under current keep_recent_turns");
  equal(context.context_version, before.context_version);
  equal(context.system_prompt, turns[4]!.prompt);
  deepStrictEqual(context.turns, before.turns.slice(context.compressed_turns));
  for (const memory of context.compressed_memory) deepStrictEqual(memory.variables, turns[memory.id - 1]!.variables);
  console.log(JSON.stringify({source:"configured live provider",session_id:id,elapsed_ms:performance.now()-started,evaluation:context.last_compression_evaluation,compressed_memory:context.compressed_memory},null,2));
} finally {
  await fetch(`${base}/sessions/${id}`, {method:"DELETE"});
}

}
void main().catch(error => {
  console.error(`[FAIL] Live compression: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
