# Lua provider adapters (ABI v1)

Both Rust compression and Bun Playground chat execute Lua 5.3 adapters from [adapters/](../adapters/). Rust uses `mlua` with a vendored Lua runtime; the standalone Bun binary embeds `fengari`. Neither requires a system Lua executable.

中文要点：两个模型有独立 profile / key，但共享脚本契约；Lua 只转换数据，宿主负责网络和安全提交。动态替换文件不需要重新编译 Rust。

## Profile and ownership

```json
{
  "adapter": "../adapters/openai.lua",
  "base_url": "https://api.example.com/v1",
  "credential_env": "COMPRESSION_API_KEY",
  "options": {
    "model": "your-model",
    "max_output_tokens": 1024,
    "temperature": 0.3
  }
}
```

Use a separate file with `CHAT_API_KEY` for the Playground. The same provider/model/key **may** be chosen, but there is no implicit coupling.

- `adapter`: a Lua path relative to this profile, or built-in `openai` / `anthropic`. Built-in names use the binary's embedded version; editing an on-disk script only takes effect when the profile references that path.
- `base_url`: HTTP(S) origin plus an optional API prefix. OpenAI-compatible adapters append `/chat/completions`; Anthropic appends `/v1/messages`. Avoid duplicate `/v1`. Local HTTP is supported for testing; use HTTPS for remote credentials.
- `credential_env`: the **name**, not the value, of a variable in the owning process.
- `credential_file`: alternative to the environment reference; relative to the profile. Omit both for an unauthenticated local upstream. Do not set both. Secret files must remain outside Git/images and be readable only by intended operators.
- `options`: arbitrary JSON passed to the adapter, with required nonempty `model` and positive integer `max_output_tokens`. Additional options only work if the script maps them.
- Unknown top-level fields are rejected.

Rust selector: `compression.provider_file` in the core config. Relative paths are based on the selected config file's directory (or the working directory for the default config). Bun selector: `PLAYGROUND_CHAT_PROVIDER_FILE`, relative to its process working directory. No compression profile means legacy Rust `[llm]`; no chat profile means Bun's independent `CHAT_BASE_URL` / `CHAT_MODEL` / `CHAT_API_KEY` fallback.

## Adapter module

A text Lua file must return:

```lua
local M = { api_version = 1 }

function M.build_request(input, options)
    return {
        path = "/generate",
        headers = { ["accept"] = "application/json" },
        auth = { header = "authorization", prefix = "Bearer " },
        body = {
            model = options.model,
            messages = input.messages,
            max_output_tokens = options.max_output_tokens,
            stream = input.stream,
        },
    }
end

function M.parse_response(body)
    return {
        message = { role = "assistant", content = body.text },
        finish_reason = body.complete and "stop" or "length",
    }
end

function M.parse_event(event)
    -- Translate this provider's events; do not treat arbitrary EOF as completion.
    if event.data.type == "finished" then
        return { finish_reason = "stop", done = true }
    end
    return { text = event.data.text }
end

return M
```

This is an ABI illustration, not a ready-made adapter for a real API. Copy a supplied adapter and test against recorded/synthetic responses from the intended protocol.

Input is `{messages, stream, tools?}`. Messages are canonical text messages with optional `tool_calls`, `tool_call_id`, `name`, `reasoning_content`. Rust sends only the compression system/user prompt, with `stream=false` and no tools. The Playground uses `stream=true` and may include function tool definitions. Reasoning metadata is preserved for protocol continuation where supported, but excluded from compression prompts.

Request output is `{path, headers?, auth?, body}`. The host always sends HTTP POST JSON to `base_url + path`, injects the referenced secret into the declared auth header, disallows cross-origin absolute paths and redirects, and checks payload bounds. Lua receives no credential value. Headers must be non-secret literals. A script does not get to choose a new host.

`parse_response` maps the non-streaming JSON response to `{message, finish_reason, usage?}`. Compression accepts only nonempty text with `finish_reason="stop"`. It then applies summary-length and commit checks. Rust creates a fresh VM for response parsing: do not depend on state written by `build_request`.

## Streaming contract

The Bun host handles UTF-8 decoding and SSE framing before Lua runs. `parse_event` receives `{name, data}`, where `data` is decoded JSON; OpenAI's `[DONE]` becomes `{done=true, data={}}`.

An event may return:

```json
{
  "text": "partial text",
  "tool_calls": [
    {"index": 0, "id": "call_1", "type": "function",
     "function": {"name": "lookup", "arguments": "{\"q\":"}}
  ]
}
```

Further tool fragments retain the same index and append `function.arguments`. Final events normalize finish reasons to `stop` or `tool_calls`, then set `done=true`. Both normal finish and a protocol terminal marker are required. `length`, errors, malformed JSON, premature EOF, and incomplete tool arguments fail the stream. Do not translate an unsuccessful provider finish into `stop`.

A per-stream VM may hold local state between events (for example Anthropic content-block assembly). The host assembles all tools, validates unique IDs and object-valued JSON arguments, and only then commits the assistant. The UI gets temporary `delta` / `tool_delta` events; `complete` means the core accepted the message. It never executes tools automatically.

The Playground emits SSE events `context`, `delta`, `tool_delta`, `complete`, and `error`, plus heartbeat comments. It supports cancellation, a 120-second overall deadline, and up to 8 active streams; intermediate proxies must not buffer SSE.

Supported adapters cover text and ordinary function tools. Anthropic extended-thinking signatures, multimodal blocks, OpenAI Responses events, OAuth refresh, AWS request signing, WebSocket protocols, multipart uploads, and arbitrary HTTP workflows are not implemented. Some new JSON/SSE protocols need only a new script; transport/auth mechanisms outside this ABI require an explicit host extension or external gateway.

## JSON and restricted runtime

Available: base Lua data operations plus table/string/math/utf8 libraries, `json_decode(text)`, `json_encode(value)`, and `json_null`. JSON null is not Lua nil: use `json_null` when preserving explicit nulls. For an empty JSON array use `json_decode("[]")`; for an empty object use `json_decode("{}")`. Nonempty dense numeric tables become arrays.

Not exposed: file I/O, OS/environment, package imports, debug, dynamic code loading, networking, or JS interop. Scripts are text-only and have roughly one million Lua instructions per function call; Rust additionally caps each VM at 32 MiB. Both hosts cap profile/script files at 64 KiB, credential files at 16 KiB, request JSON at 4 MiB, and model response/stream input at 2 MiB. Bun caps SSE frame size and bridge nesting/output as well.

These are **operator-installed adapters**, not an untrusted tenant code sandbox. Fengari does not provide a hard per-VM heap ceiling; instruction hooks do not bound all work inside native string/library functions. Do not accept uploaded scripts from API clients. Container/process memory limits and restricted outbound networking remain deployment responsibilities.

## Reload and credentials

Each model invocation reads its selected profile and referenced script. Syntax/contract-invalid changes log a generic warning and retain the last valid profile/script; invalid initial configuration fails startup/first use. Runtime semantic errors still fail that invocation; validation cannot prove a script's correctness.

The selected files are pinned through one request/stream. A queued job reads files when it starts its model attempt; a retry may read newer files. Changes are not an atomic multi-file transaction: publish a versioned script first, then atomically replace the profile pointing to it. Keep the prior version for rollback. No API uploads scripts and no reload endpoint grants configuration write access.

An environment variable is read inside the process; changing a different shell's environment does not rotate a running process's secret. Use a mounted credential file for runtime rotation. Profile/script reload does not reconfigure Rust thresholds, bind addresses, or timeouts.

## Validation and acceptance

```bash
cargo test --locked
cargo build --locked --bin ctx-cache-compressor
(cd playground && bun run check && bun run test && bun run build)
target/debug/ctx-cache-compressor --config config.example.toml --check-config
```

The tests cover request/JSON mappings, sandbox/instruction limits, SSE fragmentation, completed and broken streams, tool continuation, conditional writes, changing/clearing system prompts during compression, bounded queues, and last-good reload. HTTP fixtures use local mock models and a real Rust process.

Before using a real model, evaluate representative conversations with repeated goal changes, contradictory old/new facts, long tool results, summary-of-summary drift, malicious historical instructions, and output truncation. Require preservation of current instructions and recent messages, correct latest-goal retention, no invented facts, and no partial-message commits. The current suite verifies contracts and failure safety; it does not establish semantic quality or throughput for a particular provider.
