import recordsText from "../../testdata/context-diff/five-turns.jsonl" with { type: "text" };
import expected from "../../testdata/context-diff/expected-contexts.json";

export type ModelContext = {
  prompt: Array<{ role: string; content: string }>;
  messages: Array<Record<string, unknown>>;
  tools: Array<Record<string, unknown>>;
  parameters: Record<string, unknown>;
  inputs: Record<string, unknown>;
};

export type Output = { messages: Array<Record<string, unknown>> };

export type Operation = {
  op: string;
  path: string;
  value?: unknown;
  start?: number;
  delete?: string;
  insert?: string;
};

export type Call = {
  revision: number;
  kind: "snapshot" | "patch";
  context?: ModelContext;
  diff_context?: { base_revision: number; ops: Operation[] };
  output: Output;
};

export type Turn = {
  schema: string;
  session_id: string;
  turn_id: number;
  calls: Call[];
};

export const fixtureTurns = recordsText.trim().split("\n").map(line => JSON.parse(line) as Turn);
export const expectedInputs = new Map(expected.map(item => [item.revision, item.context as ModelContext]));
export const labels = ["语文老师", "历史老师", "数学 · 提示", "数学 · 核对", "回到语文"];

export function fixtureCalls(index: number) {
  return fixtureTurns[index]!.calls.map(call => ({
    context: expectedInputs.get(call.revision)!,
    output: call.output,
  }));
}

export function sameJSON(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((value, index) => sameJSON(value, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every(key => Object.hasOwn(right, key) && sameJSON(left[key], right[key]));
}
