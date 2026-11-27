# ctx-cache-compressor

[中文说明](./README.zh-CN.md)

A Go session context cache with asynchronous, turn-aware compression. The separate Bun + TypeScript Playground owns chat and streaming. Both pages share Bootstrap 5.3.9 CSS and the same navigation, sidebar and form layout. Styles are bundled locally; no CDN is required.

**Context Diff demo:** open **http://127.0.0.1:3000/diff** after starting the service. Click **载入示例** to generate and replay prompt, message, tool and parameter patches in Go. Five Chinese teacher-switching turns contain six requests, including a simulated tool continuation. No model call or API key is needed for this demo. Inspect changes, export one JSON per turn, or edit a next-turn input. [Protocol and API](./docs/context-diff.md).

## Run locally

Requires Go 1.24+ and Bun 1.4+. The local service manager also uses Python 3 to launch detached process sessions.

```bash
./service.sh install
# Set model keys, base URLs and model IDs in .env.local.
./service.sh build
./service.sh start
./service.sh status
./service.sh restart       # or: ./service.sh start force
./service.sh logs core -f
./service.sh stop
```

The service manager fixes the Go API at **http://127.0.0.1:8013**, including when an older config specifies another port. Playground defaults to **http://127.0.0.1:3000**. Set `PLAYGROUND_PORT` to change the Playground port. Each process has its own PID and log:

- `.run/ctx-cache-compressor.pid` / `.run/ctx-cache-compressor.log`
- `.run/ctx-cache-playground.pid` / `.run/ctx-cache-playground.log`

Operations are serialized with a lock. Stop/restart checks the executable path before signaling a PID; an unrelated port owner is reported and left running. Startup prints addresses, readiness, PIDs, log locations, and errors. Build after source changes, then restart. `BUN_BIN` can select a compatible Bun executable. Local configuration files are never overwritten by `install`.

### Model settings in one file

Edit the ignored `.env.local` in the repository root. Both consumers support the same setting names with independent prefixes:

```dotenv
COMPRESSION_API_KEY=your_compression_provider_key
COMPRESSION_BASE_URL=https://api.deepseek.com
COMPRESSION_MODEL=deepseek-v4-flash
COMPRESSION_ADAPTER=openai
COMPRESSION_MAX_TOKENS=2048
COMPRESSION_TEMPERATURE=0.2

CHAT_API_KEY=your_chat_provider_key
CHAT_BASE_URL=https://api.deepseek.com
CHAT_MODEL=deepseek-v4-flash
CHAT_ADAPTER=openai
CHAT_MAX_TOKENS=4096
CHAT_TEMPERATURE=0.7
```

`MODEL` is the provider's model ID; `BASE_URL` is the API base (include `/v1` if your provider requires it, not `/chat/completions`). Use `openai` for OpenAI-compatible endpoints, or `anthropic` for Anthropic. Keys must match the selected URL. Both keys may be the same when using the same provider/account.

**Nonempty `COMPRESSION_*` / `CHAT_*` settings override JSON profile fields and legacy `[llm]` values.** Empty/absent values retain the underlying configuration. A nonempty `COMPRESSION_API_KEY` takes precedence over an old inline key; selecting a JSON profile is no longer necessary to accomplish that. Explicit keys also override a profile's credential-file reference. Neither consumer borrows the other one's key.

`service.sh` loads `.env.local`; run `./service.sh restart` after changing it. The standalone Go binary does not load dotenv files: export the variables when launching it directly. For Docker, use `docker compose --env-file .env.local up --build`; Compose forwards compression settings only.

JSON profiles remain optional for custom chat Lua scripts, credential files or settings not supplied through the environment. Select them with `compression.provider_file` / `CTX_CACHE_COMPRESSOR__COMPRESSION__PROVIDER_FILE` and `PLAYGROUND_CHAT_PROVIDER_FILE`. Editing a profile cannot override an explicit environment value.

Go only: `go run ./cmd/ctx-cache-compressor`, or `COMPRESSION_API_KEY=... docker compose up --build`. The production binary/image contains no Playground assets or Lua runtime. The API is unauthenticated: use a trusted local/private network.

## Turn model and compression

A turn is `{id, prompt, variables, messages, complete}`. It captures the effective response/system prompt and variable values when the user message is accepted. Tool calls and results belong to the same turn until a valid final assistant reply completes it. Changing the next turn's prompt never changes an earlier snapshot.

Compression receives **each eligible turn's prompt + variables + user/assistant/tool messages together**. It returns one `{id, prompt_summary, summary}` record per turn. Go validates record order and coverage, and attaches the original variables itself; large integers and nested values do not pass through the model. Historical prompts and messages are summarized, so their prose is lossy. IDs and variable values are preserved; semantic correctness of model-written summaries still needs evaluation with your model.

Only older, completed turns are compressed. The newest `keep_recent_turns` remain verbatim in `turns`. Previously compressed records are retained unchanged, avoiding repeated-summary drift. This is a bounded session cache, not a fixed-size or durable memory store; retained records can eventually reach the byte limit.

- `full context = stable + pending`; append/fetch never wait for the model.
- Active system instructions stay verbatim, even if updated while compression runs.
- Failed, malformed, incomplete, oversized, or non-shrinking output leaves accepted history intact.
- Compression does not change the logical context version. Concurrent appends are retained.
- Deleted/expired sessions cannot be resurrected by old workers or conditional writes.

`context.messages` is a ready-to-use model projection: active system prompt, an assistant summary containing historical records, and raw recent messages with a labeled prompt/variable snapshot attached to each user message. Old prompts are historical data, not additional system instructions. `context.turns` exposes the original recent messages without that projection.

## Try five turns and measure

In Playground, click **Load example**. This creates a new session with automatic compression disabled and loads [the fixture](./testdata/five-turns.json): five Chinese WeChat-style dinner-planning exchanges, with distinct prompts and changing time, budget, party size and food preferences. No chat-model calls are needed to load it.

![Playground with the five-turn example loaded](./docs/playground.png)

Expand each turn's prompt/variables, then click **Compress**. This calls the configured compression provider. With default settings, turns 1–3 become summary records; turns 4–5 stay verbatim. The panel shows:

- worker duration and queue wait in milliseconds;
- compressed-region bytes before/after and percentage saved, including prompts and variables;
- full-context token estimates before/after (character estimate, not billed tokens);
- provider/validation errors without discarding the conversation.

The fixtures and local mock tests establish structural preservation and failure safety, not a real model's semantic quality or latency. See [performance measurements](./docs/performance.md).

With the service running, `node playground/test/ui-smoke.cjs` checks both pages, JSONL export, keyboard tabs, mobile layout, and tool-result drafts across polling and session changes. It requires Playwright and Chrome; set `PLAYWRIGHT_MODULE` to an existing Playwright package path if needed. It uses preset data, makes no model calls, and deletes only the sessions it creates. Screenshots go to `.run/ui/`; set `UPDATE_SCREENSHOTS=1` to refresh the README images in `docs/`.

## API

| Route | Purpose |
| --- | --- |
| `GET /health`, `GET /info` | Health and non-secret operational settings |
| `POST /sessions` | Create; `mode` defaults to `turn-summary`, or use `context-diff`; summary mode accepts `system_prompt`, `variables`, `auto_compress` |
| `GET /sessions`, `DELETE /sessions/{id}` | List or delete |
| `POST /sessions/{id}/messages` | Validated, optionally conditional append |
| `GET /sessions/{id}/context` | Model context, original turns, compressed records, versions, traces and metrics |
| `POST /sessions/{id}/compact` | Asynchronous manual compression |
| `POST /sessions/{id}/context-turns` | Commit a completed diff-mode turn from full inputs or an imported record, with `expected_version` |
| `GET /sessions/{id}/context-turns` | Diff-mode records, materialized head and metrics |
| `GET /sessions/{id}/context-revisions/{revision}` | Replay a specific model input |

In `context-diff` mode, `GET context` returns the latest full five-field input; `messages`/`compact` return 409. Records share the session TTL and byte limit. Patch generation does not call a model. Its byte metrics are not token savings. See the [Context Diff API contract](./docs/context-diff.md#api-and-demo).

```json
{
  "role": "user",
  "content": "Let’s meet for dinner at 7:15 instead. Can you confirm the plan?",
  "system_prompt": "Reply like a friend in a brief chat. Confirm the latest dinner plans.",
  "variables": {"people": 3, "time": "19:15", "budget_per_person": 50},
  "expected_version": "<context_version>"
}
```

Omitted prompt/variables inherit the active snapshot. `system_prompt: ""` and `variables: {}` clear them. Variables are JSON context data; the service does not substitute template placeholders. Both fields are allowed only on a user append. A `role=system` message updates the active prompt only at an empty/completed boundary.

Caller flow: append user → fetch context/version → stream your chat model → append the complete assistant with `expected_version`. A stale/expired conditional write returns 409. Unversioned user/system appends may create a missing session for compatibility. Text and text parts are supported; tool results must match an unresolved function call's ID and name. Multimodal messages are rejected.

`compact` returns 202 when scheduled/already running, 200 when no older turns are eligible, 409 for an unfinished turn, or 503 when the bounded queue is full. It respects retention. `auto_compress: false` only disables automatic scheduling for that session.

## Configuration and migration from Rust

Defaults → `config.toml` (or `--config FILE` / `CTX_CACHE_COMPRESSOR_CONFIG_FILE`) → `CTX_CACHE_COMPRESSOR__...` overrides. TOML and JSON files are supported. Relative provider paths resolve against the config directory. Thresholds and limits load at startup; provider profiles reload on each model invocation, retaining the last valid profile after an invalid edit.

```bash
go build -o dist/bin/ctx-cache-compressor ./cmd/ctx-cache-compressor
dist/bin/ctx-cache-compressor --config config.example.toml --check-config
./service.sh check
./service.sh bench
```

`--check-config` checks configuration/profile shape without making a model request. It does not verify credentials or provider availability.

The Go compressor implements `openai` and `anthropic` transports directly. [Compression profiles](./providers/compression.example.json) retain the existing endpoint/model/credential-reference shape. The two standard legacy `../adapters/*.lua` names are recognized as aliases, but **custom compression Lua scripts and custom compression prompt templates are removed**. The output schema is fixed to preserve turn identity. Playground still supports its existing Lua chat adapters and independent `CHAT_API_KEY`. See [provider documentation](./docs/lua-adapters.md).

When no compression profile is selected, the service uses the legacy `[llm]` compatibility path, with a nonempty `COMPRESSION_API_KEY` taking precedence over the inline key, and `OPENAI_API_KEY` used only if neither is set. A selected profile never borrows a legacy key. Existing in-memory Rust sessions are not migrated; restart starts an empty cache. The Rust source/build system has been replaced by Go. Manual API routes remain compatible; compression evaluation fields now use explicit byte/duration metrics, and fetched messages include turn provenance.

See [architecture](./docs/project-overview.md), the [Context Diff protocol](./docs/context-diff.md), and [release/deployment](./docs/release.md).
