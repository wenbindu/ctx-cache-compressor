# Validation and performance

Summary-mode measurements below were taken on 2026-11-13, macOS arm64 / Apple M1, Go 1.24.3, Bun 1.4.4. Context Diff measurements are documented separately below. Measurements are single-machine observations, not production capacity guarantees or a Rust-vs-Go comparison.

## Context Diff: generation and replay

The teacher-switching fixture has five completed turns and six model inputs, including one tool-call continuation. Both generated Go patches and the original handcrafted JSONL patches reconstruct all six independently specified inputs exactly. Outputs/tool results are synthetic; no model calls are made.

| Measurement | Result | Scope |
| --- | ---: | --- |
| Full inputs vs Go-generated representation | 6,323 → 3,506 bytes; **44.6% saved** | Initial input snapshot plus subsequent `diff_context` objects |
| Full inputs vs original handcrafted patches | 6,323 → 3,763 bytes; 40.5% saved | Same baseline, different valid edit scripts |
| Five-turn generate + validate + replay benchmark | 2,212,963 ns/op (~2.21 ms) | In-process Go, 300 ms benchmark window on Apple M1; excludes network/model |
| Benchmark allocations | 1,314,004 B/op; 35,619 allocs/op | Complete six-request/five-turn path, including JSON validation and copies |
| Local API smoke generation/replay cumulative timing | 4.809 ms | One observed run on 2026-11-20; varies with load |

Byte counts exclude outputs, turn/call envelopes, and the additional materialized latest input. They are neither total-memory savings nor model-input token savings. Go chooses field replacement when it is smaller than text splices; all changes remain reconstructable. The ledger retains a full head for fast reads and replays older inputs from the first snapshot.

Validation: `go vet`, all Go race tests, all 23 Playground tests, type checks and both binary builds passed. The API smoke test exercises all five writes, six historical reads, stale-base rejection and unchanged state after failure. Chrome verified the compiled `/diff` page at 1440px and 390px: step-through, full demo, tool continuation, change views, restored JSON, export, custom input, invalid-input preservation, and no page errors or horizontal overflow. [Screenshot](./context-diff.png).

```bash
python3 scripts/context_diff_smoke.py
go test ./internal/contextdiff -run TestFiveTurnsGenerateAndImport -v -bench BenchmarkFiveTurns -benchmem -benchtime=300ms
```

## Five-turn preservation case

Shared data: [five-turns.json](../testdata/five-turns.json). The fixture is a natural Chinese WeChat-style conversation about dinner after work, without repeated filler. Each turn has its own response prompt and variables: budget 80 → 50 yuan per person, time 19:00 → 19:30 → 19:15, company area → a familiar congee restaurant near home, party size 2 → 3, and added cilantro/seafood restrictions. Default retention keeps the last two turns.

Verified:

- The compressor receives prompts, variables and user/assistant messages for turns 1–3 with the correct IDs.
- Summaries retain those IDs and corresponding prompt summaries; Go copies the original variable values.
- Turns 4–5 remain byte-equivalent as JSON data, with original message content.
- The fifth prompt remains the active system prompt; compression does not change `context_version`.
- Failed, truncated, malformed, wrong-ID, oversized and non-shrinking responses preserve originals.
- A blocked model request does not block append/fetch. Pending writes survive replacement.
- Exact large integers, nested objects, null, inherited values and explicit clearing are covered separately.

## Measurements

| Measurement | Result | Scope |
| --- | ---: | --- |
| Five-turn create + 10 appends + fetch + delete | 323,934 ns/op (~0.324 ms) | In-process store benchmark; no network/model |
| Fetch five-turn context through HTTP handler | 175,224 ns/op (~0.175 ms) | httptest recorder, serialization included; no TCP |
| Five-turn lifecycle allocations | 155,113 B/op; 1,782 allocs/op | Benchmark above |
| Fetch allocations | 81,490 B/op; 628 allocs/op | Benchmark above |
| Deterministic summarizer: selected region | 2,118 → 873 bytes; **58.8% saved** | Minimal mock summaries, three turns |
| Deterministic summarizer: full context | 737 → 552 estimated tokens | Character heuristic; not model billing |
| Deterministic summarizer worker duration | 0.200 ms | Includes validation/commit, no upstream HTTP |
| Browser fixture: selected region | 2,118 → 882 bytes; **58.4% saved** | Mock provider retains each first user sentence |
| Browser fixture: full context | 737 → 553 estimated tokens | Same character heuristic |
| Browser fixture worker / queue | 117.523 ms / 0.213 ms | Local HTTP mock deliberately delays 80 ms |

Byte reduction measures serialized eligible turns (including prompts/variables) versus replacement records, not the full session or the complete upstream request. Full-context token estimates are measured before/after commit with the same retained suffix. Worker duration includes retries, validation and commit; queue wait is reported separately. Results differ between the two mocks because their summary text differs.

## Real-provider attempt

An earlier attempt using the previous English fixture and the existing local compression configuration failed authentication. The upstream returned **HTTP 401**. No valid summary was produced; the new Chinese fixture has only been tested with local mocks. Real-provider quality, latency and reduction remain **unverified**. Original history was retained, the synthetic session was removed and no credentials were changed. Supply valid credentials for the selected compression provider before rerunning:

```bash
./service.sh start
bun playground/test/live-compression.ts
```

This explicitly calls the configured provider and may incur usage charges. It checks structural preservation, prints metrics and summary records for semantic inspection, then deletes its synthetic session. It does not certify semantic accuracy automatically.

## Commands and browser checks

```bash
go test -race ./...
go test ./internal/cache -run TestFiveTurns -v -bench . -benchmem -count=1
(cd playground && bun run check && bun run test && bun run build)
```

The Playground suite has 20 tests, covering early deltas, cancellation, truncation, tool continuation, stale final commits, profile reload, fixture loading, variable forwarding and environment-over-profile configuration. Local mocks and a real Go process are used.

Headless Chrome exercised the compiled Playground: Load 5 turns → inspect prompt/variables → Compress → wait for summary → verify retained turns, variables, active prompt and metrics. Desktop (1440 px) and mobile (390 px) passed with no page errors or horizontal overflow. [Screenshot](./playground.png).

The service manager was exercised in one lifecycle: start, restart with changed PIDs, repeated start without duplication, status and graceful stop. The API bound 8013, Playground 3000, and each had its own PID/log file. Go vet, configuration checks, binary builds and release archive creation passed. Docker configuration was updated; the container image was not built during this verification.
