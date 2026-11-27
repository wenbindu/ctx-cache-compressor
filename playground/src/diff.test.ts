import { describe, expect, test } from "bun:test";
import { fixtureCalls, fixtureTurns, expectedInputs, sameJSON } from "./diff-fixture";

describe("context diff demo contract", () => {
  test("five turns contain six distinct requests and a tool continuation", () => {
    expect(fixtureTurns).toHaveLength(5);
    expect(expectedInputs.size).toBe(6);
    expect(fixtureCalls(1)).toHaveLength(2);
    expect(fixtureCalls(1)[0]!.output.messages[0]!.tool_calls).toBeDefined();
    expect(fixtureCalls(1)[1]!.context.messages.at(-1)!.role).toBe("tool");
    expect(sameJSON(fixtureCalls(0)[0]!.context.prompt,fixtureCalls(4)[0]!.context.prompt)).toBe(true);
  });
  test("a response enters the next request only", () => {
    const first = fixtureCalls(0)[0]!;
    expect(first.context.messages).toHaveLength(1);
    expect(sameJSON(fixtureCalls(1)[0]!.context.messages[1],first.output.messages[0])).toBe(true);
  });
  test("comparison preserves array order, absence, null, false and zero", () => {
    expect(sameJSON({b:1,a:2},{a:2,b:1})).toBe(true);
    expect(sameJSON([1,2],[2,1])).toBe(false);
    expect(sameJSON({}, {a:null})).toBe(false);
    expect(sameJSON(false,0)).toBe(false);
  });
});
