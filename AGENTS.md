# AGENTS.md

Public agent and automation guide for `ctx-cache-compressor`.

This file is intentionally repository-facing and tool-agnostic. It should help automated contributors and human maintainers work safely in this codebase without depending on private local workflows.

## Project Summary

`ctx-cache-compressor` is a Rust service for:

- storing conversation messages per session
- returning a merged live context view
- compressing older turns asynchronously through a Lua provider adapter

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
6. chat orchestration and streaming belong to the separate Playground or calling application, never Rust routes
7. active system instructions remain verbatim and are not replaced by an older compression snapshot
8. streamed assistant messages are committed only after valid completion, using a context version check

## Key Areas

- `src/session/`
  - session model
  - role validation
  - turn-boundary logic
  - session store and TTL cleanup
- `src/compression/`
  - compression planning
  - prompt construction
  - scheduler
  - message replacement logic
- `src/api/`
  - HTTP DTOs
  - handlers
  - routes
- `playground/`
  - Bun + Vanilla TypeScript + CSS local debugging app
  - proxies only the Rust routes needed for inspection
  - compiles to a standalone local binary
- `adapters/`, `providers/`, `src/llm/`
  - shared Lua 5.3 protocol adapters, independent provider profiles, Rust compression transport
  - host owns HTTP, credentials, resource limits; Lua only maps data

## Configuration Rules

- Do not commit real API keys.
- Keep local secrets in `config.toml`, `config.local.toml`, env files, or environment variables, and keep those files ignored.
- Use `config.example.toml` as the public copyable baseline.
- Prefer environment variables for provider credentials:
  - `COMPRESSION_API_KEY` for Rust compression
  - `CHAT_API_KEY` for Playground chat
  - `OPENAI_API_KEY` is legacy compression-only fallback without a provider profile

## Editing Guidance

- Keep API shape and README/docs aligned.
- If a route changes, update:
  - `README.md`
  - `README.zh-CN.md`
  - relevant docs under `docs/`
  - integration tests when needed
- The Rust binary must not embed or serve Playground assets.
- If a change affects `playground/`, rebuild it before validating the page.

## Validation

Run these after meaningful Rust or route changes:

```bash
cargo fmt
cargo test
cargo build --locked --bin ctx-cache-compressor
(cd playground && bun run check && bun run test && bun run build)
```

Useful supporting checks:

```bash
scripts/smoke.sh
scripts/test_suite.sh quick
```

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
