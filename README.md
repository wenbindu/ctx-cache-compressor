# ctx-cache-compressor

[中文说明](./README.zh-CN.md)

> A session context cache with turn-aware, asynchronous compression.

The Rust service owns context state and background compaction. Your application owns chat, streaming, tools, and model behavior. The Bun + Vanilla TypeScript Playground is a separate local client, not part of the production service.

## Core guarantees

- `full context = stable + pending`; append/fetch never wait for the compression model.
- Only completed turns can be compressed; recent turns remain verbatim.
- Failed, oversized, or stale compression results preserve accepted history.
- Active system instructions are kept verbatim and may change with each new user message.
- Conditional writes reject stale chat results, including writes into a recreated session.

Sessions are process-local and TTL-expiring. This is not durable storage, an agent runtime, a model gateway, or a Redis protocol implementation.

## Start locally

```bash
./service.sh install
# Edit .env.local: set COMPRESSION_API_KEY and CHAT_API_KEY independently.
# Edit providers/compression.example.json and providers/chat.example.json,
# or copy them to ignored *.local.json profiles and point to those files.
./service.sh build
./service.sh start
```

Rust listens on port 8080; the local Playground defaults to `http://127.0.0.1:3000`. Both binaries run independently. `service.sh` loads local environment files inside its own process. Existing local configs are not overwritten: see migration below.

```bash
# Rust only; no chat credentials or Bun required:
COMPRESSION_API_KEY=... docker compose up --build
```

Compose binds port 8080 to localhost and mounts provider/script directories read-only. The container contains only Rust, Lua adapters, and the compression profile. Do not expose the unauthenticated API publicly.

## API contract

| Route | Purpose |
| --- | --- |
| `GET /health`, `GET /info` | Process health and operational configuration, no credentials |
| `POST /sessions` | Create with optional `system_prompt` |
| `GET /sessions`, `DELETE /sessions/{id}` | List / delete cached sessions |
| `POST /sessions/{id}/messages` | Append a validated message; optional conditional write |
| `GET /sessions/{id}/context` | Merged messages, versions, compression status and traces |
| `POST /sessions/{id}/compact` | Request asynchronous compaction at a completed turn |

Application flow:

```text
append user + current system prompt → fetch context/version
→ call your chat model (stream to your UI)
→ append the complete assistant with expected_version
```

Example append body:

```json
{
  "role": "user",
  "content": "The goal has changed: focus on deployment.",
  "system_prompt": "You are a concise infrastructure assistant.",
  "expected_version": "<context_version from GET context>"
}
```

Omit `system_prompt` to retain current instructions; pass `""` to clear them. A standalone `role=system` write replaces instructions only at an empty/completed boundary. Old instruction versions are not an audit log. User text remains ordinary history; changing a goal does not overwrite earlier user messages.

Append responses and fetched contexts expose `context_version`. Send it as `expected_version` on writes. A conflict or expired session returns 409; fetch and reconcile rather than blindly retrying. Compression changes the representation, not this logical version. Legacy unversioned appends can auto-create a session.

`compact` returns 202 when scheduled/already running, 200 when nothing can be compacted, 409 for an unfinished turn, or 503 when the queue is full. It respects `keep_recent_turns` and does not return a synchronous summary. Automatic compaction remains enabled by the completed-turn threshold.

Messages support text and text parts, plus function tool-call/result metadata. Tool results require `tool_call_id` and `name`; all outstanding calls must resolve before the final assistant completes a turn. Multimodal content is not supported.

## Independent Lua providers

| Consumer | Profile selector | Example credential |
| --- | --- | --- |
| Rust background compressor | `compression.provider_file` | `COMPRESSION_API_KEY` |
| Bun Playground chat | `PLAYGROUND_CHAT_PROVIDER_FILE` | `CHAT_API_KEY` |

Both use the same Lua 5.3 adapter ABI. Supplied adapters implement OpenAI-compatible Chat Completions and Anthropic Messages; this is not support for every vendor endpoint.

Profiles choose endpoint, model, generation options, script, and a credential reference. Lua maps requests/responses/events; host code owns HTTP, secrets, timeouts, and commit safety. Change a profile or referenced script to support another API without changing/rebuilding Rust. Each new invocation checks the files; an invalid reload keeps the last valid version. A request pins its script through response parsing.

See [Lua adapter contract](./docs/lua-adapters.md) for profiles, streaming, sandbox limits, and examples.

## Playground streaming

Chat endpoints are **Bun-only**: `GET /playground/config` and `POST /playground/chat`. Rust has no `/demo/*` or chat completion endpoint.

The Playground streams temporary text/tool deltas, then commits one complete assistant only after a valid terminal event and finish reason. Cancellation, truncation, or malformed tool arguments do not commit partial replies. The accepted user message remains; fetch context and use Continue / Retry. A connection can fail after a successful commit, so always fetch before retrying. Tool execution remains caller-owned.

## Configuration and migration

Core configuration order: defaults → `config.toml` (or `--config PATH` / `CTX_CACHE_COMPRESSOR_CONFIG_FILE`) → `CTX_CACHE_COMPRESSOR__...` overrides. Core limits/thresholds load at startup. Provider files load per model invocation.

```bash
ctx-cache-compressor --config config.example.toml --check-config
ctx-cache-compressor --version
```

`--check-config` validates configuration and Lua contracts without making a model request; it does not prove credentials or upstream availability.

Migration from the shared `[llm]` setup:

1. Set `compression.provider_file` (or `CTX_CACHE_COMPRESSOR__COMPRESSION__PROVIDER_FILE`) to your compression JSON profile.
2. Set `PLAYGROUND_CHAT_PROVIDER_FILE` to a separate chat profile; inject each credential into its owning process.
3. Replace any application dependency on Rust `/demo/*` with the append/fetch/model/append flow.
4. Treat `role=system` as a live instruction update, not a historical message append.

Without a compression profile, legacy `[llm]` / `OPENAI_API_KEY` remain a **compression-only** compatibility path through the built-in Lua adapter. A selected profile takes precedence and never borrows that legacy key. Playground does not share the Rust configuration.

## Development and deployment

```bash
./service.sh check
# Rust fmt/tests/build + Playground typecheck/tests/standalone build
```

Tests use mock models; local HTTP integration tests need permission to listen on temporary loopback ports. No external model credentials are needed.

See [architecture](./docs/project-overview.md), [Lua ABI](./docs/lua-adapters.md), and [release/deployment](./docs/release.md). Production packaging intentionally excludes Playground.
