# Architecture and migration analysis

The previous Rust implementation separated sessions, turn validation, compression planning, scheduling, HTTP DTOs/handlers, configuration, and Lua transport into many modules. Its active-system-prompt replacement protected current instructions but did not retain the prompt that generated each older assistant reply. A later compression pass could therefore associate historical messages with the wrong prompt.

The Go service has these packages and entrypoint:

| Location | Responsibility |
| --- | --- |
| `cmd/ctx-cache-compressor` | CLI, startup, HTTP lifecycle and shutdown |
| `internal/cache` | Turn/message validation, session state, routes, asynchronous compression |
| `internal/provider` | Native OpenAI-compatible / Anthropic compression HTTP and profile reload |
| `internal/config` | Defaults, TOML/JSON, environment overrides, limits |
| `internal/contextdiff` | Strict JSON, bounded sequence alignment, patch replay and immutable completed-turn ledger |
| `playground` | Existing separate chat streaming UI, Lua chat providers, fixture and manual compression |

```mermaid
flowchart LR
  UI[Playground] -->|append / fetch / compact| Go[Go HTTP + session store]
  UI -->|stream chat| Chat[Chat provider]
  Go -->|completed immutable turns| Worker[Bounded compression workers]
  Worker -->|prompt + variables + messages per turn| Model[Compression provider]
  Model -->|per-turn prompt summary + outcome| Worker
  Worker -->|validated replacement of older prefix| Go
```

## Reading the code

Start with the path you are changing:

| Flow | Entry points | What to look for |
| --- | --- | --- |
| Startup and shutdown | [`main.go`](../cmd/ctx-cache-compressor/main.go), [`config.go`](../internal/config/config.go) | `run` loads configuration and creates the provider, store and HTTP server. Shutdown drains HTTP handlers, then closes the store. |
| Appending and fetching | [`store.go`](../internal/cache/store.go), [`model.go`](../internal/cache/model.go) | `Append` validates message order and captures the prompt and variables when a user turn starts. `Fetch` returns the current context and version. |
| Background compression | [`compression.go`](../internal/cache/compression.go), [`provider.go`](../internal/provider/provider.go) | `schedule → compress → finish`: capture completed turns, call the model outside the session lock, validate and replace the selected prefix. |
| Committing diff turns | [`context_diff.go`](../internal/cache/context_diff.go), [`ledger.go`](../internal/contextdiff/ledger.go) | `AppendContextTurn` builds a candidate ledger outside the lock, then checks the version before committing the whole turn. One turn may contain several model calls. |
| Generating and replaying patches | [`diff.go`](../internal/contextdiff/diff.go), [`patch.go`](../internal/contextdiff/patch.go), [`json.go`](../internal/contextdiff/json.go) | `Generate` bounds alignment work and compares patch sizes. `Apply` checks the base revision and edit preconditions. `Ledger.At` replays a requested input revision. |
| Streaming chat | [`chat.ts`](../playground/src/chat.ts), [`chat-provider.ts`](../playground/src/chat-provider.ts), [`sse.ts`](../playground/src/sse.ts) | `chatRoute` stores user input, streams a preview, then commits the completed assistant message with `expected_version`. `CompletionAccumulator.complete` rejects incomplete streams. |
| Page state | [`main.ts`](../playground/src/main.ts), [`diff.ts`](../playground/src/diff.ts), [`shell.ts`](../playground/src/shell.ts) | Chat polling preserves draft instructions; diff selection ignores stale responses. The shared shell owns navigation and theme. |

The two storage paths are separate: `turn-summary` uses the background compressor; `context-diff` uses the ledger and lossless patches. Follow the session's mode when tracing a request.

## Models

Sessions select `turn-summary` (default) or `context-diff`. Diff mode captures actual model inputs `{prompt,messages,tools,parameters,inputs}` and separate completed outputs. The first call is a snapshot; subsequent calls are executable patches, grouped into one record per user turn. The new `context-turns` route generates or imports records outside the session mutex, then atomically commits with an expected-version check. Historical replay is also outside the lock; latest input is already materialized. TTL/deletion applies to the whole ledger. No chat orchestration or assets enter Go. See [Context Diff](./context-diff.md) for validation, API, limits and the `/diff` demo.

`Message` retains text/text-parts, reasoning metadata for protocol continuation, and function tool calls/results. `Turn` captures a monotonically increasing ID, the effective prompt, exact JSON variables, original messages, and completion status. A user append starts a turn; a final assistant with all tools resolved completes it. Instructions can change only at a completed boundary or atomically with the next user append.

`Memory` stores a turn ID, model-written prompt summary and outcome summary, and host-copied original variables. No model output can change variable values or invent/reorder IDs. Prompt prose and narrative remain lossy and require semantic evaluation. Previous memories are not sent for repeated summarization; all remain available to future chat calls. Large variable maps or many summaries can exhaust the session byte limit.

## Concurrency and representation

A short map mutex guards session membership. Each session has its own mutex. Scheduling acquires capacity without waiting, snapshots only eligible completed turns, then releases the session lock before upstream HTTP. Running + waiting jobs are bounded; concurrent HTTP calls are bounded separately. While a snapshot runs, appended turns form the pending suffix. Fetch merges the stable and pending views without waiting for the model.

Completed turns are immutable. A successful job replaces only its selected prefix with memories and retains the current prompt and all new turns. A failed job does not mutate accepted history. Prefix IDs and deletion state protect commit. Session recreation uses a new random generation in `context_version`; compression changes representation, not the logical message/instruction version. Each accepted append increments that version.

TTL checks occur on access and periodic cleanup. Deleted/expired session objects are marked before removal so an old worker cannot affect a new one. HTTP/model bodies, session bytes, traces, retries, request deadlines and job capacity are bounded. Shutdown cancels model requests and waits for workers.

## API projection

`GET context` exposes original retained `turns`, `compressed_memory`, active `system_prompt`/`variables`, and projected `messages`. Projected user content includes labeled JSON provenance; old prompts are never replayed as active system messages. The summary is an assistant historical-data message. The original content remains available in `turns`.

Active instructions are verbatim. Variables are stored as `json.RawMessage` values, preserving large integers without float conversion. Omitted prompt/variables inherit; empty string/object clears. Variables are data, not template interpolation.

## Configuration ownership

`service.sh` loads `.env.local`. Nonempty `COMPRESSION_*` and `CHAT_*` values override model profile settings, including URL, model ID, protocol, key, output limit and temperature. Compression environment keys also override old inline `[llm].api_key`; the legacy OPENAI_API_KEY is only a last fallback without a selected profile. Files remain optional configuration sources; live profile reload reapplies environment overrides. Tests isolate developer endpoints and keys before creating mock providers.

## Simplifications and compatibility

The Go compressor uses two explicit native transports, removing the compression Lua VM, script sandbox, arbitrary request mappings, recursive summary merge and custom prompt-template system. Playground retains its existing independent Lua streaming providers, cancellation and conditional final commit. No chat or assets moved into Go.

Main routes and configuration/environment names remain. New fields: per-turn variables/provenance, `auto_compress`, structured memories and explicit latency/byte metrics. Default API port is 8013. Old standard adapter path names are aliases; custom compression scripts require a native transport extension or upstream compatibility gateway. Existing in-memory sessions do not migrate.

## Verification

Tests exercise the shared five-turn fixture, different prompts, changing/cleared/inherited/nested variables, exact large integers, tool boundaries, invalid inputs, TTL, byte/session limits, queue saturation, failure/timeout/malformed summaries, auto/manual compression, concurrent reads/writes, recreated sessions, provider mappings/reload and streaming commit/cancellation. Run `./service.sh check`, then `./service.sh bench`. See [performance](./performance.md).
