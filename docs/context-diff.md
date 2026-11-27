# Context Diff v1

Status: **implemented in Go and the standalone Playground at `/diff`**. [中文](./context-diff.zh-CN.md)

The primary object is a versioned model input. Store the first input in full, then record the executable changes from the previous input. Track prompt, message, tool, parameter, and auxiliary-input changes without asking an LLM to reconstruct missing data.

For input revision `i`, define `C_i = {prompt, messages, tools, parameters, inputs}` and `D_i = diff(C_(i-1), C_i)`. The contract is `apply(C_(i-1), D_i) == C_i`. Equality preserves JSON values, string contents, and array order; it does not preserve HTTP serialization whitespace or JSON object-key order. An edit distance is only a score; a diff contains the operations needed for reconstruction.

## Context fields

| Field | Shape | Meaning and diff strategy |
| --- | --- | --- |
| `prompt` | Ordered instruction-block array | Actual rendered instructions, with each block's `role` and `content`. Preserve role, order, whitespace, punctuation, and negation. Diff blocks, then text inside changed blocks. |
| `messages` | Ordered message array | The history actually supplied to this request, including the current user input. Usually append messages; explicitly encode edits, insertions, trimming, or replacement by summaries. Preserve content parts, tool-call IDs, tool results, and opaque continuation fields where required. |
| `tools` | Ordered tool-definition array | Available capabilities: names, descriptions, parameter schemas, and other provider fields. Diff the full definition, not only the name. |
| `parameters` | Object | Effective nonsecret request parameters, such as `model`, `temperature`, output limit, `tool_choice`, response format, seed, and parallel-tool settings. Preserve provider-specific fields and absence versus explicit values. |
| `inputs` | Object | Other relevant inputs and rendering provenance: `variables`, additional request fields, retrieval inputs, or immutable attachment references. A reference is replayable only while its exact content remains available. |

All five fields are present in a snapshot, including empty arrays/objects. Missing optional object members, `null`, `false`, `0`, `""`, and empty containers are distinct. Variables and numeric values are copied by the host without an LLM rewrite or a float64 round-trip.

This normalized layout puts instruction blocks before conversational messages. An adapter must preserve the supported provider's actual instruction priority and ordering. A provider input that cannot be represented reversibly must be rejected by that adapter until an explicit mapping is defined; silently moving interleaved instructions is not lossless. The protocol is not a claim of universal wire-format compatibility.

API keys and authorization headers stay outside this document, in `.env.local` or environment configuration. Transport retries and timeouts are operational metadata. `parameters.model` records the effective model used, rather than changing the configuration source. The fixture's `fixture-model` is an inert placeholder.

## One JSON record per completed user turn

A turn has `schema`, `session_id`, `turn_id`, and an ordered `calls` array. Usually it contains one call. A tool workflow may contain several, each with its own input and output. This preserves one JSON per user turn without assuming that the prompt stays constant inside a turn.

Each call has:

- `revision`: a consecutive model-input revision within the session, starting at 1. This is a proposed ledger field, **not** the existing HTTP `context_version`.
- `kind`: `snapshot` for revision 1, otherwise `patch`.
- For a snapshot: `context`, the complete input; no `diff_context`.
- For a patch: `diff_context: {base_revision, ops}`; no `context`. `base_revision` must equal the immediately preceding committed/staged input revision.
- `output: {messages: [...]}`: the valid completed output of that call, outside its input context. Tool-call requests are assistant output messages; tool results enter the next request's `messages`.

The input is captured immediately before the model call. Its response cannot retroactively become part of that input. In the next request, the previous response appears in the diff only if the application actually includes it in the request history. No replay code may append `output` automatically.

Calls within a turn are staged in order. Publish a completed turn atomically after valid completion and the application's context-version checks. Incomplete streams remain pending and are not sealed as successful output. This does not move orchestration, tool execution, or streaming into Go cache routes.

## Diff operations

Use [RFC 6901 JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901) paths, including `~0` for `~` and `~1` for `/`. Operations execute sequentially against the result of the previous operation.

V1 accepts the `add`, `remove`, `replace`, and `test` operations with [RFC 6902](https://www.rfc-editor.org/rfc/rfc6902) value semantics, plus the custom `splice_text` operation below. `move`, `copy`, and unknown operations are rejected in this version. Consequently this is **a custom Context Diff format, not a standard JSON Patch document**, and must not be labeled `application/json-patch+json`.

Paths must address a field within the context; an empty root path is not supported. The five required context fields cannot be removed. Array indexes refer to the current intermediate array; `-` is supported only for an array `add`. `add` requires an existing parent, `remove`/`replace`/`test` require an existing target, and failed `test` aborts the patch. Array `add` inserts one value: adding multiple messages requires multiple operations, not an array-valued append.

```json
{"op":"splice_text","path":"/prompt/1/content","start":2,"delete":"语文","insert":"历史"}
```

This changes `你是语文老师。` to `你是历史老师。`:

1. The target must be a string. `start` is a nonnegative, zero-based **Unicode scalar-value** index in the string as it exists when this operation executes; it is not a UTF-8 byte or UTF-16 code-unit index.
2. `delete` and `insert` are strings. The substring starting at `start` must exactly match `delete`; otherwise reject. An empty `delete` inserts, and an empty `insert` deletes.
3. Replace that exact substring with `insert`. Do not normalize Unicode, trim text, or silently approximate a match. Reject invalid Unicode scalar sequences.
4. If generating several splices against one original string, emit nonoverlapping edits from higher indexes to lower indexes, or recompute indexes after each edit. Replay always uses sequential semantics.

The same text operation can target a message's textual content or a tool description. For large or unrelated text changes, a field-level `replace` can be smaller than a splice containing both the deleted and inserted text.

Unmentioned paths are unchanged. `ops: []` means unchanged input. `replace /tools` with `[]` means disable all tools; omitting a tool operation means retain the previous tool list. Tool availability and actual tool execution are different: definitions belong to `tools`, while calls/results belong to output and message history.

## Generation and replay

1. Capture the actual complete input. Compare against the latest materialized input, not the original first-turn input and not the last response.
2. Recursively compare objects. Preserve array order; use exact common-prefix detection for the common append-only message case. Compare complete tool definitions, even when their names are unchanged.
3. The Go implementation trims matching text prefixes/suffixes, then uses rune-level LCS alignment for up to 65,536 cells per text comparison and 1,000,000 cells per request diff. Larger edits fall back to a single middle splice. It chooses between the resulting operations and a field replacement by encoded size. A scalar Levenshtein distance alone is insufficient, and minimal edit count is not necessarily minimal serialized size.
4. Choose text splices or field replacement by encoded size. Keep revisions even when an old prompt returns: `A → B → A` is two transitions, not a no-op.
5. Apply a candidate patch to a copy. Check session identity, expected base revision, operation validity, limits, and the resulting context shape. Commit only if the entire turn's replay succeeds. A failure leaves the previous state and original records intact.
6. Maintain a materialized head for fast fetches. Historical revisions currently replay from the first snapshot outside the session lock; checkpoints are a future optimization. TTL/deletion removes an entire session, so retained patches never outlive their baseline.

JSON decoding rejects duplicate keys, malformed Unicode and nesting beyond 64 levels. Numbers retain their decimal representation, with a 1,024-character limit; numeric comparison never expands powers of ten or uses float64. A turn permits up to 32 calls, each output up to 256 assistant messages, and a patch up to 4,096 operations. The configured session-byte limit bounds records plus materialized head. Replaying intermediate states has a work budget of 32 times that byte limit. Hashes are not specified in v1.

## API and demo

Create with `POST /sessions {"mode":"context-diff"}`. This mode shares session TTL, deletion, size limits and optimistic `context_version` checks with the cache. It does not enable the lossy summarizer. Existing sessions default to `turn-summary`; sending `messages` or `compact` to a diff session returns 409.

| Route | Behavior |
| --- | --- |
| `POST /sessions/{id}/context-turns` | Atomically commit a completed turn; generate patches from full inputs or validate an imported record. |
| `GET /sessions/{id}/context-turns` | Return records, materialized head, current version and cumulative metrics. |
| `GET /sessions/{id}/context-revisions/{revision}` | Replay and return a specific model input. |
| `GET /sessions/{id}/context` | In diff mode, return the latest full input and metrics. |

Generation request:

```json
{
  "expected_version": "<context_version from create or fetch>",
  "completed": true,
  "turn_id": 1,
  "calls": [{
    "context": {
      "prompt": [{"role":"system","content":"你是语文老师。"}],
      "messages": [{"role":"user","content":"这句诗是什么意思呀？"}],
      "tools": [],
      "parameters": {"model":"fixture-model","temperature":0.5},
      "inputs": {"variables":{"年龄":8}}
    },
    "output": {"messages":[{"role":"assistant","content":"我们一起看看这句诗。"}]}
  }]
}
```

To import, supply `record` instead of `turn_id`/`calls`, retaining `expected_version` and `completed:true`. The record's `session_id` must match the target session. Calls and turns must be consecutive. Clients assert valid completion; the service validates message shape and rejects a final output still requesting tools, but does not execute or verify an external model stream. Invalid records return 400, stale versions/bases return 409, size/work limits return 413, and missing revisions return 404. A failed turn commits no calls. Diff generation happens outside the session lock and is committed with a version compare-and-swap.

Open `http://127.0.0.1:3000/diff`, then click **载入示例** or **追加一轮**. The browser supplies full expected inputs to Go; Go generates the records, replays them, and the browser checks every replay against the originals. Inspect changes, full turn JSON, restored input, and simulated conversation/tool outputs. Export JSONL or edit the next turn's input and synthetic response. The existing `/` chat Playground remains available. The demo does not make model calls. Its JSON editor rejects unsafe integers; use raw API JSON for large numeric values.

Run `python3 scripts/context_diff_smoke.py` against a running local API for a full generation/replay/rollback smoke test. Go tests also import the original handcrafted patches, test Unicode and number fidelity, and exercise concurrency and atomic failure. `go test ./internal/contextdiff -run '^$' -bench BenchmarkFiveTurns -benchmem` measures the complete five-turn generation/replay path.

## Five-turn fixture and acceptance

[five-turns.jsonl](../testdata/context-diff/five-turns.jsonl) contains exactly five JSON lines, one per completed turn. [expected-contexts.json](../testdata/context-diff/expected-contexts.json) contains six independently specified expected inputs: the history turn includes a tool-call continuation.

| Turn | Calls / input revisions | Changes |
| --- | --- | --- |
| 1 | 1 | Full Chinese-language lesson context; no tools. |
| 2 | 2, 3 | Switch to history, enable `lookup_history`, change variables/tool choice, append prior response and user question; then append an assistant tool call and its simulated tool result. |
| 3 | 4 | Switch to math hints, remove the history tool, change temperature and variables, append messages. |
| 4 | 5 | Same teacher; change the rule from withholding the answer before submission to confirming it after submission. |
| 5 | 6 | Return to the original Chinese-language prompt, remove math mode, add lesson progress, append messages. |

All outputs and tool results are authored fixture data; no model or tool is executed. The fixture emphasizes change coverage, not optimal patch size. The old dinner-chat fixture is unchanged.

Acceptance checks: every reconstructed input equals its expected context; output is not prematurely included; multi-call turns retain distinct inputs; prompt return and small rule changes survive; stale bases, invalid paths, bad substring matches, and partial failures do not mutate the head. Also cover Chinese/emoji indexing, tool-schema-only changes, message edits/trimming, escaped pointers, large numbers, and the distinction between absent and null/false/empty values.

## Relation to compression

Context Diff is a **lossless representation**. Optional semantic summarization is a later, separately evaluated operation. A summary replacing messages must itself appear as an explicit context change; original records remain available within the configured retention contract.

The application materializes a complete supported provider request before inference. Sending this custom patch to a stateless model endpoint does not reconstruct history automatically. Compare storage bytes, patch generation/replay cost, and actual model-input tokens separately. Keep a materialized head so append/fetch never wait for background summarization; commit compression only at completed turn boundaries, preserving active instructions and pending messages.
