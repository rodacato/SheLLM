# API Compatibility Guide

How SheLLM maps to the official OpenAI and Anthropic APIs: what works, what is ignored, and what
differs when you point an SDK's base URL at SheLLM instead of a first-party API. For a first call
and SDK snippets, start with [`usage.md`](./usage.md).

---

## Endpoint Mapping

| Official API | SheLLM Endpoint | Format |
|---|---|---|
| `POST /v1/chat/completions` (OpenAI) | `POST /v1/chat/completions` | OpenAI |
| `POST /v1/messages` (Anthropic) | `POST /v1/messages` | Anthropic |
| `GET /v1/models` (OpenAI) | `GET /v1/models` | OpenAI |

---

## Supported Parameters

### POST /v1/chat/completions (OpenAI format)

| Parameter | Status | Notes |
|---|---|---|
| `model` | **Required** | Must be a SheLLM model name (see `/v1/models`) |
| `messages` | **Required** | Array of `{ role, content }`. Content can be a string or an array of `text` and `image_url` parts (§6) |
| `messages[].role` | **Supported** | `system`, `developer` (read as `system`), `user`, `assistant` |
| `max_tokens` | **Accepted** | Integer 1-128000. Validated, then ignored — no CLI has a token-cap flag, so it does not shorten the answer |
| `temperature` | **Accepted** | Number 0-2 |
| `top_p` | **Accepted** | Number 0-1 |
| `reasoning_effort` | **Supported** | `minimal`, `low`, `medium` or `high`; `minimal` runs as `low`, the floor both CLIs accept. Omitted, Claude uses `SHELLM_CLAUDE_EFFORT` and Codex its own configuration. Any other value is a 400 |
| `stream` | **Supported** | `true` enables SSE streaming |
| `response_format` | **Supported** | `{ type: "json_schema", json_schema: { name, schema, strict? } }`, `{ type: "json_object" }` or `{ type: "text" }`. `name` is 1–64 letters, digits, `_` or `-`; the schema is at most 100 KiB, because Claude takes it as one command-line argument. The answer is the JSON as a string in `choices[0].message.content`; streamed, it arrives whole in a single `delta.content` chunk once the CLI has validated it (see the capability matrix) |
| `stop` | **Validated** | String or array of up to 4 strings. Validated but not passed to providers |
| `n` | **Ignored** | Always returns 1 choice |
| `seed` | **Ignored** | |
| `user` | **Ignored** | |
| `frequency_penalty` | **Ignored** | |
| `presence_penalty` | **Ignored** | |
| `logprobs` | **Ignored** | |
| `top_logprobs` | **Ignored** | |
| `logit_bias` | **Ignored** | |
| `tools` / `functions` | **Rejected** | A non-empty list is a 400 `unsupported_parameter` with `param` naming the field: function calling is not supported yet, and answering in prose would break a caller waiting for a tool call. An empty list is accepted |
| `tool_choice` / `function_call` | **Rejected when it forces a call** | `"required"` or a named function is a 400 `unsupported_parameter`; `"none"` and `"auto"` are accepted and change nothing |

### POST /v1/messages (Anthropic format)

| Parameter | Status | Notes |
|---|---|---|
| `model` | **Required** | Must be a SheLLM model name |
| `max_tokens` | **Required** | Integer 1-128000. Required per Anthropic spec |
| `messages` | **Required** | Array of `{ role, content }`. Content can be string or `[{ type: "text", text: "..." }]` |
| `messages[].role` | **Supported** | `user`, `assistant`, and `system` mid-conversation, which the API also accepts; put the main instructions in top-level `system`. Any other role is a 400. As on the API, a user message with empty content and a conversation ending in an `assistant` message (a prefill, which no current model accepts) are a 400 |
| `system` | **Accepted** | String or array of `{ type: "text", text: "..." }` blocks |
| `temperature` | **Accepted** | Number 0-1 (stricter than OpenAI's 0-2) |
| `top_p` | **Accepted** | Number 0-1 |
| `stream` | **Supported** | `true` enables Anthropic SSE streaming |
| `stop_sequences` | **Validated** | Array of strings. Validated but not passed to providers |
| `output_config.format` | **Supported** | `{ type: "json_schema", schema }`. The answer is the JSON as the text block, validated by the CLI the way `response_format` is on `/v1/chat/completions` (see the capability matrix); streamed, it arrives whole in one delta. The schema is at most 100 KiB |
| `output_config.effort` | **Supported** | `low`, `medium`, `high`, `xhigh` or `max`, passed to the CLI. Omitted, Claude uses `SHELLM_CLAUDE_EFFORT` |
| `metadata` | **Ignored** | |
| `top_k` | **Ignored** | |
| `tools` | **Rejected** | A non-empty list is a 400 `invalid_request_error` saying function calling is not supported yet. An empty list is accepted |
| `tool_choice` | **Rejected when it forces a call** | `{ "type": "any" }` or `{ "type": "tool" }` is a 400; `auto` and `none` are accepted and change nothing |

---

## Key Differences from Official APIs

### 1. Model Names

Model names map to the CLI's own aliases — `claude-haiku` becomes `--model haiku`. `GET /v1/models` lists every name that routes plus the models the CLIs report for this account, each with its limits: `context_window`, `context_window_1m`, `reasoning_efforts` and the rest, and in `x_shellm.sources` whether each came from the CLI, from the hand-kept manifest (`config/model-limits.yaml`) or from the 200,000-token default ([ADR-0009](../adr/0009-model-limits-manifest.md)). The limits inform; they never reject a request. Any other `claude-*` id is passed through to the CLI unchanged.

**1M context** is on by default: a named model the CLI lists a 1M variant for (`claude-sonnet`, `claude-opus`, `claude-fable` on the account this was written on) runs as the CLI's `<alias>[1m]`, and `/v1/models` shows its `context_window_1m`. With `SHELLM_CLAUDE_LONG_CONTEXT=false` it is asked for the way the Anthropic API asks for it: the same model id plus the header `anthropic-beta: context-1m-<date>` (any date), on `/v1/messages` or `/v1/chat/completions`. `claude-haiku` and the bare `claude` run at their normal window either way.

A name no provider owns (`gpt-4o`) is rejected with 400 `invalid_request` before any process starts. A `claude-*` or `codex-*` name the CLI itself rejects comes back as 404 `model_not_found`.

### 2. Authentication

SheLLM uses its own API keys (printed by `shellm init`, or created in the dashboard or with `POST /admin/keys`), not OpenAI or Anthropic keys. Pass them as `Authorization: Bearer <key>` or `x-api-key: <key>`; both work on every `/v1` endpoint, so either SDK's default header is accepted.

### 3. `temperature` Range

- **OpenAI endpoint** (`/v1/chat/completions`): 0-2 (matches OpenAI spec)
- **Anthropic endpoint** (`/v1/messages`): 0-1 (matches Anthropic spec)

If you're swapping between endpoints, be aware of the different valid ranges.

The claude and codex CLIs have no temperature flag, so SheLLM validates the value and ignores it for them.

### 4. `max_tokens` Requirement

- **OpenAI endpoint**: Optional. Validated when present and never passed on: no CLI has a token cap
- **Anthropic endpoint**: **Required** (per Anthropic spec). Requests without `max_tokens` return 400.

### 5. Token Usage

- **Non-streaming**: Both endpoints return the token counts the CLI reports, each in its API's own terms. On `/v1/chat/completions`, `prompt_tokens` counts every input token and `prompt_tokens_details.cached_tokens` says how many came from the cache; `completion_tokens` includes the reasoning, broken out in `completion_tokens_details.reasoning_tokens`. On `/v1/messages`, `input_tokens` is only the uncached part, with `cache_creation_input_tokens` and `cache_read_input_tokens` beside it, as Anthropic reports them; both keys are always present, `null` when the provider does not report that counter (Codex reports no cache writes).
- **Streaming (Anthropic)**: `message_start` carries an *estimated* `input_tokens` (~4 chars per token) and cache counts of `0`, because nothing is known when the stream opens. `message_delta` carries the CLI's own `output_tokens`, `input_tokens` and cache counts, and falls back to the same estimate only if the provider reports none. The official SDKs overwrite the start values with the delta's, so `finalMessage().usage` holds the real counts.
- **Streaming (OpenAI)**: with `stream_options: { include_usage: true }` the last chunk carries the same `usage` as a buffered response, `prompt_tokens_details.cached_tokens` included.

### 6. Content Format

Both endpoints accept content as a string or as an array of content parts:

```json
// String (simple)
{ "role": "user", "content": "Hello" }

// Array of parts (multimodal-compatible format)
{ "role": "user", "content": [{ "type": "text", "text": "Hello" }] }
```

On `/v1/chat/completions` a `user` message may also carry images, as OpenAI's `image_url` parts:

```json
{ "role": "user", "content": [
  { "type": "text", "text": "Photo 1: front" },
  { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,/9j/4AAQ…", "detail": "high" } }
] }
```

- **Only `data:` URLs** of `image/jpeg`, `image/png`, `image/webp` or `image/gif`. A remote URL
  is a 400: fetching whatever address a caller names, from the server, is an SSRF.
- **Limits:** `SHELLM_MAX_IMAGES` per request (counted across every message; `0` turns images
  off) and `SHELLM_MAX_IMAGE_BYTES` per image, decoded. The body of this endpoint may be up to
  `SHELLM_MAX_CHAT_BODY_BYTES` (a 413 beyond it); every other endpoint stays at the fixed 256 kB.
  Defaults are in [`src/config/schema.js`](../../src/config/schema.js).
- **The bytes must match the declared type.** A PNG labelled `image/jpeg` is a 400 here instead of
  a 502 from the provider.
- **Every refusal is a 400 whose message names the image**, so a client can drop them and retry
  as text.
- `detail` is accepted and ignored. Resize before sending: Claude scales anything over about
  1568 px on its long edge down anyway, so a larger photo only costs upload time.

The prompt stays one flattened string (§1), and each image keeps its place in it as an
`[image N]` marker. Claude receives the real interleaving; Codex receives the images as
attachments and the markers tell them apart.

Audio and tool_use blocks are rejected with a 400, and `/v1/messages` still accepts text blocks
only.

### 7. Streaming Format

- **OpenAI** (`/v1/chat/completions`): `data: {...}\n\n` chunks with `data: [DONE]\n\n` terminator. Each chunk is a `chat.completion.chunk` object.
- **Anthropic** (`/v1/messages`): Named SSE events (`event: message_start`, `event: content_block_delta`, etc.) following the Anthropic streaming protocol.

### 8. Error Formats

Each endpoint returns errors in its respective API's format:

**OpenAI errors** (`/v1/chat/completions`):
```json
{
  "error": {
    "message": "Missing required field: model",
    "type": "invalid_request_error",
    "code": "invalid_request",
    "param": null
  }
}
```

A prompt past the model's context window is a 400 `context_length_exceeded` carrying the CLI's own
count, for example `limit 200000`. There is no separate character cap: the body limit and the
model's window are the bounds.

**Anthropic errors** (`/v1/messages`, and any other `/v1` path when the request carries
`anthropic-version`, which the Anthropic SDK always sends):
```json
{
  "type": "error",
  "error": {
    "type": "invalid_request_error",
    "message": "Missing required field: model"
  },
  "request_id": "…"
}
```

Every response carries the request id twice, as `x-request-id` and as Anthropic's `request-id`.

A failure after a stream has opened arrives in the stream, typed the way the buffered response
would type it: an `error` chunk with `type` and `code` on `/v1/chat/completions`, an
`event: error` with an Anthropic error type (`api_error`, `rate_limit_error`, …) on
`/v1/messages`. Both SDKs raise it as an `APIError` while iterating.

### 9. Rate Limiting

SheLLM has its own rate limiting (configurable per API key and globally). Rate limit errors return 429 with a `Retry-After` header, matching both APIs' conventions.

---

## What's NOT Supported

These features are not implemented and will be silently ignored or rejected:

| Feature | Status | Both APIs |
|---|---|---|
| **Function calling / Tools** | Rejected (400) | A non-empty `tools` (or legacy `functions`) and a `tool_choice` that forces a call are refused in each endpoint's error shape, before any process starts or any stream opens. The CLIs run with their own tools off ([ADR-0002](../adr/0002-cli-internal-tools-off.md)) |
| **Images by URL** | Rejected (400) | Only inline `data:` URLs on `/v1/chat/completions` (§6); `/v1/messages` takes text only |
| **Embeddings** | Not available | No `/v1/embeddings` endpoint |
| **File uploads** | Not available | No file API |
| **Batch API** | Not available | No batch endpoint |
| **Assistants API** | Not available | OpenAI-specific |

---

## Provider Capability Matrix

Not all SheLLM providers support all parameters equally:

| Capability | Claude | Codex |
|---|---|---|
| Prompt | stdin: plain text, or one stream-json message when it carries images. Never an argument, which Linux caps at 128 KiB | stdin (`-`), with the system prompt prepended |
| System prompt | `--system-prompt-file`, the text in a `0600` file in the request's directory — always passed, empty when the caller sends none, so the CLI never falls back to its own coding-agent prompt. The CLI still adds its working directory, an empty temp dir, to the context, so a bare greeting may mention it | Prepended to the prompt |
| Reasoning effort | `--effort` | `-c model_reasoning_effort="<level>"` |
| Temperature | Ignored — no CLI flag | Ignored — no CLI flag |
| Top P | Ignored — no CLI flag | Ignored — no CLI flag |
| Max tokens | Ignored — no CLI flag | Ignored — no CLI flag |
| JSON mode (`json_object`) | Appends an instruction | Appends an instruction |
| JSON Schema (`json_schema`) | `--json-schema`, the answer is the CLI's `structured_output`. Streamed, it arrives whole in one chunk once the CLI has validated it, never piece by piece: when the model's first attempt fails the schema the CLI asks again, and pieces of the failed attempt could not be taken back. Keepalive comments hold the connection meanwhile. A turn that ends without it is a 502. A top-level `$schema` is dropped first: the CLI validates under its own draft and refuses a schema that names another, which every Zod 4 schema does. A schema it still refuses is a 400 naming `response_format` | `--output-schema` with the schema in a `0600` file in the request's directory. OpenAI's strict mode applies whatever `strict` says: a schema without `additionalProperties: false` and every property in `required` is a 400 naming `response_format` |
| Images | One stream-json user message on stdin (`--input-format stream-json`), images as base64 blocks in place; never written to disk | `-i image-N.<ext>` per image, each a `0600` file in the request's directory, removed with it on success, failure or disconnect |
| Streaming | Token deltas (`--output-format stream-json`) | Whole messages — it yields on `item.completed`, not per token |

Codex runs `codex exec --ephemeral --skip-git-repo-check -s read-only --json -c features.memories=false`, one process at a time: concurrent processes race on its OAuth refresh (openai/codex#17340). Memories are pinned off whatever the host's `config.toml` says, because they would carry one client's prompts into another's answer. A failed turn is read from the events, never from the exit code, which can be 0 on a failure (openai/codex#1018).

Bare `codex` resolves to the default from the baked catalog, **not** to `~/.codex/config.toml`: without `-m` the CLI falls back to whatever that file names, and a ChatGPT account answers *"model is not supported"* to it. `codex-<model>` passes `<model>` to `-m` directly.

---

## Conformance with the Official SDKs

`test/sdk/` runs the official Node SDKs — `openai` and `@anthropic-ai/sdk`, pinned in
`devDependencies` — against a SheLLM listening on a real port, with only the `claude` binary
replaced by one that replays a recorded CLI transcript. Each SDK completes a buffered call, a
streamed call and its stream helper (`chat.completions.stream().finalChatCompletion()`,
`messages.stream().finalMessage()`) with no client-side workaround, reads the usage including the
cache counters, and raises SheLLM's errors as its own typed classes: `BadRequestError` for the
tools refusal and an unknown model, `AuthenticationError` for a wrong key (the Anthropic SDK sends
it as `x-api-key`), `InternalServerError` for a CLI crash, `APIError` for one mid-stream.

Fixed because the SDKs exposed them: the mid-stream Anthropic error carried `server_error`, a type
that API never sends; and `stop_details`, `container`, `logprobs` and `message.refusal`, which the
SDKs type as always present and nullable, were absent.

Known differences, left as they are:

| Field | What SheLLM sends | Why |
|---|---|---|
| Anthropic `usage.cache_creation`, `server_tool_use`, `service_tier`, `inference_geo`, `output_tokens_details` | absent | The CLI reports some of them, but they describe Anthropic's billing of the CLI's own call, not anything the caller controls. The counters a caller reads — input, output and both cache counts — are all there |
| `stop_reason` / `finish_reason` | always `end_turn` / `stop` | No CLI has a token cap or a stop-sequence flag, so neither `max_tokens` nor `stop` can end a turn early |
| `message_start.usage.input_tokens` | an estimate | The real count exists only once the CLI finishes; `message_delta` carries it and the SDK's stream helper adopts it |
| OpenAI `system_fingerprint`, `service_tier` | absent | Optional in the SDK's types; nothing to report |
| Anthropic `temperature` on current models | accepted and ignored | The API refuses it on current models; no CLI has the flag, so refusing would only break callers that still send it |
| Anthropic `max_tokens: 0` | a 400 | It is the API's cache pre-warm, and a CLI turn has no cache of the caller's to warm |
| Anthropic thinking blocks | never sent | The answer comes back; the CLI's thinking stays in the CLI |
| A streamed request for an unknown `claude-*` or `codex-*` model | a 200 whose stream carries an `error` event | Any `claude-*` or `codex-*` name passes to the CLI, the first to know it does not exist, after the stream opened. The API answers 404 before streaming; both SDKs raise either way |
| `GET /v1/models` with `anthropic-version` | the OpenAI shape | Not supported yet, nor `GET /v1/models/{id}` |

`test/conformance/` closes the gap the SDK tests leave open, since their fixtures are ours: each
case is sent once to the first-party API and recorded, and CI compares SheLLM's response with
that recording field by field, offline. A difference is either fixed or accepted with its reason
in the case, and the ones a client could notice belong in the table above. How to record and
triage is in its README.

## Testing Compatibility

To verify your client works with SheLLM, send a request with extra fields that your SDK might include:

```bash
# OpenAI-style with extra fields (should succeed — extras are ignored)
curl -X POST http://localhost:6100/v1/chat/completions \
  -H "Authorization: Bearer $SHELLM_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude",
    "messages": [{"role": "user", "content": "Hello"}],
    "temperature": 0.7,
    "n": 1,
    "seed": 42,
    "user": "test"
  }'

# Anthropic-style with system as array
curl -X POST http://localhost:6100/v1/messages \
  -H "Authorization: Bearer $SHELLM_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude",
    "max_tokens": 1024,
    "system": [{"type": "text", "text": "Be concise."}],
    "messages": [{"role": "user", "content": "Hello"}]
  }'
```
