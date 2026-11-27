# Providers: native Go compression and Lua Playground chat

Go compression uses native `openai` / `anthropic` HTTP transports. Playground chat retains the Lua ABI below. There is no Lua VM in the Go service.

## Environment settings (recommended)

Configure model connections in `.env.local`, loaded by `service.sh`:

| Setting suffix | Go compression | Playground chat |
| --- | --- | --- |
| API key | `COMPRESSION_API_KEY` | `CHAT_API_KEY` |
| API base URL | `COMPRESSION_BASE_URL` | `CHAT_BASE_URL` |
| Model ID | `COMPRESSION_MODEL` | `CHAT_MODEL` |
| Protocol/adapter | `COMPRESSION_ADAPTER` | `CHAT_ADAPTER` |
| Maximum output tokens | `COMPRESSION_MAX_TOKENS` | `CHAT_MAX_TOKENS` |
| Temperature | `COMPRESSION_TEMPERATURE` | `CHAT_TEMPERATURE` |

Nonempty values override profile settings; blank or absent values inherit. Token limits must be positive integers; temperature must be finite and between 0 and 2 (including zero). Go accepts native `openai` / `anthropic`; Playground also accepts chat Lua paths. The effective settings are validated and pinned for one invocation. An explicitly configured API key replaces the profile's credential reference; without it, credential files/references continue to work. No credentials cross between chat and compression. No selected compression profile means legacy `[llm]` defaults, still overridden by the same `COMPRESSION_*` variables. `OPENAI_API_KEY` is only a final legacy fallback.

Restart after editing `.env.local`; changing a file does not change a running process's environment. Docker Compose requires `--env-file .env.local` to use this file and forwards compression variables only. JSON profiles below are optional advanced configuration.

## Compression profile

```json
{"adapter":"openai","base_url":"https://api.example.com/v1","credential_env":"COMPRESSION_API_KEY","options":{"model":"your-model","max_output_tokens":2048,"temperature":0.2}}
```

Select via `compression.provider_file`. Paths resolve against the config directory. `credential_file` (relative to the profile) is an alternative to `credential_env`; do not set both. Omit both for a local unauthenticated test server. Selected profiles never borrow legacy credentials. Profiles reload for each invocation, with last-valid fallback on invalid edits; one invocation pins a profile. Files are bounded to 64 KiB and credential files to 16 KiB.

OpenAI-compatible requests append `/chat/completions`; Anthropic appends `/v1/messages` without duplicating `/v1`. Requests are non-streaming with a fixed structured-summary prompt. OpenAI requires `finish_reason=stop`; Anthropic requires `stop_reason=end_turn`. Truncation, tools, malformed JSON, redirects and oversized responses are rejected. Input contains completed turn snapshots; output must be `{"turns":[{"id":1,"prompt_summary":"...","summary":"..."}]}`. IDs and ordering are validated before replacement; variables are copied by Go. HTTP limits: 4 MiB request, 2 MiB response; retries and timeouts use core config. HTTP 4xx other than 408/429 is not retried. Upstream response bodies and credentials are not included in errors.

The standard legacy paths `../adapters/openai.lua` and `../adapters/anthropic.lua` are accepted as protocol aliases. Custom Lua scripts and custom compression templates are no longer supported on the compression side. The old `[llm]` config remains a native OpenAI-compatible fallback if no profile is selected.

## Playground Lua profile

Select `PLAYGROUND_CHAT_PROVIDER_FILE`. Use `CHAT_API_KEY` independently. The profile has the same endpoint/options/credential references, but `adapter` may be a Lua script path relative to the profile or built-in `openai` / `anthropic`. The standalone Bun binary embeds Fengari and the supplied adapters. It does not read Go's configuration or credentials. Unknown top-level fields are rejected. Local HTTP works for fixtures; remote deployments should use HTTPS.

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

Input is `{messages, stream, tools?}`. Messages are canonical text messages with optional `tool_calls`, `tool_call_id`, `name`, `reasoning_content`. The Playground uses `stream=true` and may include function tool definitions. Reasoning metadata is preserved for protocol continuation where supported, but excluded from compression prompts.

Request output is `{path, headers?, auth?, body}`. The host always sends HTTP POST JSON to `base_url + path`, injects the referenced secret into the declared auth header, disallows cross-origin absolute paths and redirects, and checks payload bounds. Lua receives no credential value. Headers must be non-secret literals. A script does not get to choose a new host.

`parse_response` maps the non-streaming JSON response to `{message, finish_reason, usage?}`. This non-streaming Lua mapping remains available for adapter contract tests. Go does not invoke this Lua function; its native transport independently validates structured summaries.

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

Not exposed: file I/O, OS/environment, package imports, debug, dynamic code loading, networking, or JS interop. Scripts are text-only and have roughly one million Lua instructions per function call. The Playground caps profile/script files at 64 KiB, credential files at 16 KiB, request JSON at 4 MiB, and model response/stream input at 2 MiB. Bun caps SSE frame size and bridge nesting/output as well.

These are **operator-installed adapters**, not an untrusted tenant code sandbox. Fengari does not provide a hard per-VM heap ceiling; instruction hooks do not bound all work inside native string/library functions. Do not accept uploaded scripts from API clients. Container/process memory limits and restricted outbound networking remain deployment responsibilities.

## Reload and credentials

Each model invocation reads its selected profile and referenced script. Syntax/contract-invalid changes log a generic warning and retain the last valid profile/script; invalid initial configuration fails startup/first use. Runtime semantic errors still fail that invocation; validation cannot prove a script's correctness.

The selected files are pinned through one request/stream. A queued job reads files when it starts its model attempt; a retry may read newer files. Changes are not an atomic multi-file transaction: publish a versioned script first, then atomically replace the profile pointing to it. Keep the prior version for rollback. No API uploads scripts and no reload endpoint grants configuration write access.

An environment variable is read inside the process; changing a different shell's environment does not rotate a running process's secret. Use a mounted credential file for runtime rotation. Profile/script reload does not reconfigure Go thresholds, bind addresses, or timeouts.

## Validation and acceptance

```bash
./service.sh check
./service.sh bench
```

Tests use local mock models and a real Go process, covering profile reload, request mappings, invalid compression output, SSE fragments, broken/cancelled streams, tool continuation and conditional commit. Evaluate real models separately for preservation of prompt intent, chronological variable changes, decisions, and language. A valid response shape does not prove semantic accuracy.
