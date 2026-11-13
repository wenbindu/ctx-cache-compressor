# Architecture and product boundary

[中文版本](./project-overview.zh-CN.md)

## Decision

Keep the product as a **stateful context tool**, not a chat server. Session IDs, TTL, incremental append, fetch, and asynchronous compaction justify stateful storage. A separate stateless `compress(messages)` endpoint could be added if a caller needs it, but is not necessary for this cache contract and is not implemented.

The evolution is deliberate: Rust-embedded HTML → separate Bun Playground → no chat orchestration in Rust. Lua is a protocol extension point, not a new agent runtime.

```text
Application / local Playground
  ├─ append, fetch, compact ──► Rust context service
  │                              └─ bounded compression scheduler
  │                                  └─ compression profile + Lua → model
  └─ chat profile + Lua → streaming model
       └─ completed assistant + expected_version → Rust append
```

An application can use any chat SDK without Lua. Lua chat adapters are the Playground's example integration, not a prerequisite for using the core.

## Ownership

| Concern | Owner |
| --- | --- |
| Message schema, sequence validation, session limits and TTL | Rust session service |
| Current instructions, context versions, stable/pending consistency | Rust session service |
| Compression selection, instruction prompt, retries, safe replacement | Rust compressor |
| Vendor payload/auth-header mapping and response/event mapping | Operator-installed Lua |
| HTTP, secret lookup, redirects policy, size/deadline limits | Rust or Bun host |
| Chat prompt design, streaming UI, tool execution, chat retries | Application / local Playground |

Keep chat billing/routing, agents, plugins with arbitrary I/O, tool execution, and UI out of Rust. Do not add an Nginx-style worker process architecture just for resemblance. Borrow the useful operational properties: a small native service, explicit configuration, validation before starting, reloadable extension files, non-root packaging, bounded background work, and observable state.

## Session consistency

`stable` holds the current instruction, optional summary, and uncompressed history; `pending` receives messages while a snapshot is being compressed. Fetch always returns both, without waiting for the model.

A completed turn is `user → assistant`, or `user → assistant(tool_calls) → tool results → … → final assistant`. New user turns may arrive while compression is running, but only a completed stable snapshot is selected.

Three distinct versions avoid unnecessary conflicts:

- `stable_revision`: internal historical representation guard against stale compaction commits.
- `context_version`: UUID for logical appends/instruction updates; the external compare-and-set token. Compression alone does not change it.
- `instruction_revision`: monotonically increasing current-instruction revision for inspection.

A new user append and its optional instruction replacement are validated/committed under one session lock. Compression excludes the live instruction and, when committing, reattaches the **current** instruction, not the snapshot copy. Changing instructions therefore neither aborts useful history compaction nor resurrects old instructions.

Omitted/null `system_prompt` retains current instructions; empty string clears them. Historical instruction versions are not retained. If old roles/policies need to remain auditable or task semantics must reset, the application must archive them separately or start a new session. A changed system prompt does not erase prior history.

## Compression semantics

The compressor combines previous summary + older completed dialogue, retains recent turns verbatim, and replaces history only after successful validation. Previous summaries are included in the compression-size denominator; a large prior summary is not unfairly compared only to a tiny new delta.

The compression prompt explicitly treats serialized history as data, prioritizes later corrections and the final user goal, and excludes provider reasoning metadata. Current system instructions are not passed as summarizable history. This is a quality heuristic, not a proof against prompt injection or semantic loss. Generated summaries still use the existing `[CONTEXT SUMMARY]` system-message representation; applications must treat that text as derived, untrusted history, not new authority.

A queued job owns a snapshot and a capacity permit. Active model calls are separately limited. If the automatic queue is full, append succeeds and retries scheduling at a later completed turn. Explicit compaction instead reports 503. A failed job merges pending messages back and releases its flags/permits. Each retry is a new model invocation and may observe a newer valid provider profile.

## Streaming and concurrency

Only the Bun client calls a chat model. HTTP SSE framing, fragmented UTF-8, multiline data, tool argument assembly, finish reasons, and cancellation live outside Rust. A complete validated response is conditionally appended with the fetched context version.

The Playground bounds simultaneous streams, applies one-stream-per-session coordination within that process, and does not auto-retry an already-emitted stream. External clients are coordinated by compare-and-set, not that local lock. A dropped connection after commit is ambiguous: re-fetch before continuation. The contract is stale-write protection, not exactly-once request replay or a durable transaction across two services.

## Code map

- `src/session/`: canonical message types, validation, turn parsing, TTL store.
- `src/api/`: sessions, append, fetch, compact, health/info only.
- `src/compression/`: prompt, plan, scheduler, replacement and diagnostics.
- `src/llm/`: compression trait, restricted Lua runtime, pooled HTTP transport.
- `adapters/`, `providers/`: shared Lua scripts and independent JSON profiles.
- `playground/src/chat*.ts`, `lua-adapter.ts`, `sse.ts`: example client orchestration and streaming.
- `playground/src/main.ts`: Vanilla TypeScript debugging UI.
- `service.sh`, Dockerfile, release scripts: development and production lifecycle.

## Limits and release gates

This implementation is single-process and in-memory: restarts lose sessions, replicas do not share state, and SIGTERM drains HTTP connections but does not persist/drain every queued compression job. Session byte limits are admission checks, not precise process heap accounting; no aggregate maxmemory/eviction policy exists. Token counts are character estimates, not provider tokenizer results. There is no tenant authentication, durable idempotency, true compression-quality score, or hardened arbitrary-code sandbox.

Before public production exposure: enforce authentication/network isolation; size memory and queue limits under load; evaluate factual retention, latest-goal precedence, tool-result fidelity, and injection handling with the intended model; test the container and deployment shutdown behavior. Do not interpret a shorter summary or passing mock tests as evidence of factual accuracy.

See [Lua ABI](./lua-adapters.md) and [deployment](./release.md).
