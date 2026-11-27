# AGENTS.md

Public agent and automation guide for `ctx-cache-compressor`.

This file is intentionally repository-facing and tool-agnostic. It should help automated contributors and human maintainers work safely in this codebase without depending on private local workflows.

## Project Summary

`ctx-cache-compressor` is a Go service for:

- storing conversation messages per session
- returning a merged live context view
- compressing older turns asynchronously through native provider transports

The product boundary is best understood as:

`context cache + turn-aware compressor`

Think of it as a Redis-like session cache for LLM context, with a built-in background summarizer.

## Architecture Invariants

Preserve these invariants unless the change explicitly redesigns the system:

1. `full context = stable + pending`
2. `append` must not block on compression
3. `fetch` must not block on compression
4. compression may run only at completed turn boundaries
5. compression failure must degrade gracefully without losing messages
6. chat orchestration and streaming belong to the separate Playground or calling application, never Go routes
7. active system instructions remain verbatim and are not replaced by an older compression snapshot
8. streamed assistant messages are committed only after valid completion, using a context version check

## Key Areas

- `cmd/ctx-cache-compressor/`: CLI, startup and graceful shutdown
- `internal/cache/`: per-turn prompt/variables/messages, validation, store, routes, bounded compression jobs
- `internal/contextdiff/`: strict JSON, bounded text/structural diff, lossless replay, immutable completed-turn ledger
- `internal/provider/`: native OpenAI/Anthropic compression HTTP and profile reload
- `internal/config/`: TOML/JSON, environment overrides and limit validation
- `playground/`: independent Bun + Vanilla TypeScript UI, streaming, five-turn fixture and compression controls
- `adapters/`: Playground-only Lua chat protocol mapping; Go does not execute Lua

Each turn must retain its corresponding prompt and variables. Historical prompt summaries must never replace active instructions. Go copies compressed variable values directly, without passing them through model output.

`context-diff` sessions use `context-turns` to commit complete model inputs and outputs, with `expected_version` and `completed:true`. The first call is a snapshot; later calls are patches. Generate/replay outside the session lock, commit whole turns atomically, preserve exact JSON numeric values and Unicode, and never append a call's output into its own input. The `/diff` Playground demonstrates five turns with six requests and no model calls. Existing `turn-summary` sessions retain their append/compact behavior.

## Configuration Rules

- Do not commit real API keys.
- Keep local secrets in `config.toml`, `config.local.toml`, env files, or environment variables, and keep those files ignored.
- Use `config.example.toml` as the public copyable baseline.
- Keep model connection settings in `.env.local`: `COMPRESSION_*` / `CHAT_*` keys, base URLs, model IDs, adapters, output limits and temperatures. Nonempty values override profiles and legacy settings. Isolate these variables in mock tests.
- Prefer environment variables for provider credentials:
  - `COMPRESSION_API_KEY` for Go compression
  - `CHAT_API_KEY` for Playground chat
  - `OPENAI_API_KEY` is legacy compression-only fallback without a provider profile

## Editing Guidance

- Keep API shape and README/docs aligned.
- If a route changes, update:
  - `README.md`
  - `README.zh-CN.md`
  - relevant docs under `docs/`
  - integration tests when needed
- The Go binary must not embed or serve Playground assets.
- If a change affects `playground/`, rebuild it before validating the page.

## Validation

Run these after meaningful Go or route changes:

```bash
gofmt -w cmd internal
go vet ./...
go test -race ./...
go build -o dist/bin/ctx-cache-compressor ./cmd/ctx-cache-compressor
(cd playground && bun run check && bun run test && bun run build)
```

Useful supporting checks:

```bash
scripts/smoke.sh
scripts/test_suite.sh quick
```

Local service management uses `./service.sh`, Go port 8013, and separate process-specific PID/log files under `.run/`. Keep terminal output useful for startup, restart and diagnosis.

## Documentation Expectations

For public-facing changes, prefer:

- English-first top-level docs
- Chinese mirrors where already present
- relative repository links, not machine-local absolute paths
- concise explanations of route purpose, config loading, and operator flow

## Open-Source Hygiene

Before publishing or tagging a release:

1. verify no secrets are present in tracked files
2. verify ignored local artifacts stay out of Git
3. ensure the screenshot and README reflect the current UI
4. ensure Docker and release packaging contain only production-required assets
5. confirm a final `LICENSE` file is present
