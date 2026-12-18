# Nessi Playground

This private SolidJS app uses the workspace version of `@k2b/nessi`.
**Agent** keeps the conversation.
Open **Tools** to toggle the UTC clock, context management and tool discovery.
Discovery searches a local catalog with a calculator and fictional orders.
Models without tool support use plain chat. **Generate** starts with a JSON schema for a
title and summary. **Decision** shows the probabilities for each answer.

## Run locally

Use Bun 1.4.2 and Node 24. Set the demo environment below, then run these
commands from the repository root.

```sh
bun install --frozen-lockfile
cd packages/showcase
bun run typecheck
bun run test
bun run build
bun run start
```

Open http://127.0.0.1:3988.

## Configure the demo

Set the environment on the Bun server or container. Restart it and reload the
page to pick up changes without rebuilding. The following example assumes
`API_KEY` is already set. Replace the example URL and IDs with values from
your gateway.

```sh
export BASE_URL=https://gateway.example.com/v1
export CHAT_MODELS=glm-5.3-flash,another-chat-model
export TRANSCRIPTION_MODELS=whisper-large-v3,voxtral-mini-transcribe-3.0
export DECISION_MODELS=clef-flash
```

- `BASE_URL` and `API_KEY` apply to all demo requests. Remote gateways require HTTPS.
  Local development also accepts HTTP on localhost, 127.0.0.1 and [::1]. You can also pipe the key to `bun run start --key-stdin`.
  Keep the key out of Vite, the image, and the model lists.
- `CHAT_MODELS` requires at least one OpenAI-compatible chat model for Agent
  and Generate. The first ID in each list is the default. The server rejects
  unlisted models before reserving quota.
- `TRANSCRIPTION_MODELS` uses OpenAI-compatible file transcription.
  `DECISION_MODELS` uses System One. Omit either list if the gateway lacks
  that API. The browser then offers to connect a personal provider for it.

Each list also accepts a JSON array with public display names, capabilities
and estimated rates. For example, to enable image input for one model, set

```sh
export CHAT_MODELS='[{"id":"glm-5.3-flash","name":"GLM 5.3 Flash","reasoningEffort":"low","limits":{"window":8192,"output":1024,"vision":true,"tools":true,"json":true},"rates":{"input":0.09,"output":0.314}}]'
```

Set `reasoningEffort` per model in `CHAT_MODELS` to send `reasoning_effort`
for chat, generation and summaries. A separate summary model uses its own
setting. Choose a level your gateway supports from `none`, `minimal`, `low`,
`medium`, `high`, `xhigh` and `max`. Omit the field for the provider default.

Plain IDs use an 8,192-token context estimate and up to 1,024 output tokens.
They assume tools and JSON support, with image input off and prices unknown.

### Prices

If the gateway reports a monetary amount in its response, set both variables
below. The example assumes `usage.billing.total` contains euro cents.

```sh
export COST_FIELD=billing.total
export COST_UNITS_PER_EUR=100
```

The field path starts inside `usage`. Use 1 for euros or 1000000 for
micro-euros. This mapping applies to all demo models. Leave both variables
unset if the gateway uses different currencies or undocumented units.
For a direct browser connection, enter the mapping under **Settings →
Providers → Reported cost**.

Set rates for estimates in each model’s JSON definition.
For example, `"rates":{"input":1,"output":2,"cacheRead":0.1,"cacheWrite":1.2}`
sets prices in EUR per million tokens. Cache reads and writes replace the
normal input rate for those tokens. Omitted cache rates default to the input
rate. Reasoning counts as output. For audio, set
`"rates":{"input":0,"output":0,"second":0.00003}` with the price per second.

**Response details** shows the reported price, including zero, or an estimate
from usage and rates. A combined price spans calls with both sources, such as
an agent using a tool. If any call lacks both, the total is unavailable.

## Container

The tag `playground-v3.0.1` builds `ghcr.io/k2b-dev/nessi-playground:3.0.1`
for Linux on AMD64 and ARM64. Pin the image digest for deployment. The
Playground and the npm package have separate release tags.

Build from the repository root. This example uses a key already present in the
environment and binds only to the loopback interface.

```sh
docker build -f packages/showcase/Dockerfile -t nessi-showcase .
docker run --rm -p 127.0.0.1:3988:3988 -v nessi-quota:/data \
  -e BASE_URL -e API_KEY -e CHAT_MODELS -e TRANSCRIPTION_MODELS -e DECISION_MODELS \
  -e COST_FIELD -e COST_UNITS_PER_EUR -e DAILY_CENTS nessi-showcase
```

Run one replica with persistent storage for `QUOTA_DB` (`quota.sqlite` locally
or `/data/quota.sqlite` in Docker). Set `TRUST_PROXY=1` only behind a trusted
reverse proxy that sets the rightmost `X-Forwarded-For` address. Restrict
direct access to the upstream port. Preserve the public `Host` header including
any nonstandard port. The server checks it against the browser's `Origin` and
rejects mismatches with HTTP 403. For nginx, set `proxy_set_header Host $http_host;`.

## Context and attachments

Open **Settings** to choose a theme, configure local history, edit prompts
or manage providers and spending. System and compaction prompts last until
reload. Each connection has a model type. Set the context window and output
limit in tokens for chat models and enable only the capabilities they support.

The ring next to **Run** estimates the next chat input, including the draft.
It uses UTF-8 length and an allowance for images. The response details show
provider-reported usage when available. The default demo context
window is 8,192 tokens. Set the actual model limit for a direct connection.

After two complete exchanges, choose **Compact context** to summarize the
earlier active messages. The latest exchange stays intact. The summary
counts as a model call and accompanies subsequent chat requests. Stopping
the call or receiving a partial summary leaves the old context in place.
The playground rejects summaries longer than 4,000 UTF-16 code units before
saving them. Failed automatic summaries leave the original context available
for the answer. Local history retains the original conversation and the active summary.
Choose **Inspect** on the ring to see the summary, undo it or hide and restore
individual tool results. Hidden results still go to the demo server when
using the demo. They remain readable by the context tool.

**Settings → Context** controls automatic compaction, the threshold, agent
requests, the runtime meter and the summary model. Automatic and agent
compaction start off. The meter starts on. A summary uses the chat model
unless you choose another demo model or a connected browser profile at the
same endpoint. A direct chat never sends a summary to the demo server.
Use **Settings → Prompts** for extra summary instructions.

To test discovery, ask the agent to find and load the calculator, then
multiply 141 by 47. For a larger result, ask for the sample orders and inspect
the tool output. Use a low threshold such as 10% to test automatic summaries
in a short demo chat. The ring estimates input tokens, and the library
independently estimates the active provider request before each turn.

Drop images and documents onto the composer or select them with **+**.
You can attach up to three files of 8 MB each. The browser extracts
text from PDF, TXT, Markdown, CSV, and JSON files, up to 8,000 characters
in total. Scanned PDFs need text recognition first. For models with image
input, the browser resizes PNG, JPEG, and WebP files to at most 1,280 pixels
on the longest side and encodes them as JPEG. The combined image payload
is limited to 700,000 base64 characters. Files go with the current request
only. A saved session includes filenames and any content the model repeats.

## Dictation

In **Agent**, select the microphone next to the context ring. The waveform
shows input volume. The browser holds up to 30 seconds locally. Select the
check mark to send the entire recording in one request. At the time limit,
recording stops and waits for confirmation. Cancel with **×** or Escape to
discard the recording and keep the original draft. Canceling after confirmation
can still count toward usage.

Choose **Settings → General → Dictation language** to override the browser
language or let the model detect the language. This applies to microphone
input and audio files. Use **+ → Transcribe audio** for MP3, WAV, or M4A
files up to 8 MB and 30 seconds. Selecting a file starts transcription.
Dropping a single audio file onto the Agent composer asks for confirmation first.
Review the transcript in the draft before sending it with **Run**.

Choose a transcription model or connect your own endpoint under **Settings →
Providers → Dictation**. Both input methods use file transcription.

## Requests and storage

The [privacy notice](public/privacy.html) describes the K2B demo. Before
hosting your own instance, replace it and the legal notice links in
`src/settings.tsx` with your own details. Check the actual hosting logs,
model routes, retention periods, transfer safeguards, and legal bases for
processing and browser storage before making the site public.

- The demo sends requests through the Bun server. It accepts the configured model
  catalog and streams results as newline-delimited JSON. Agent includes up to
  five complete pairs within a 12,000-byte limit including the new prompt.
  The system prompt, optional summary and attachments have separate limits.
- Custom providers receive requests directly over HTTPS.
  Providers must allow the page origin and the Authorization header via CORS.
  Connection testing reads the model catalog. Chat and file uploads use OpenAI-compatible
  APIs. Decision uses the System One protocol.
- The API key stays in memory until you reload or remove the connection.
  Remembering a provider saves its name, URL, model, capabilities, rates, and cost mapping.
  Local history keeps the last 30 sessions, including filenames and sent messages.
  Temporary sessions disappear when you leave them.
- The browser converts audio to 16 kHz mono PCM. The app does not save audio
  or create a history entry for an unsent transcript.
- The browser tracks direct spending per call. A monthly budget requires
  model rates and pauses subsequent calls once the limit is reached.
  Missing usage, concurrent tabs and other devices can leave gaps.

## Demo limits

Each IPv4 address or IPv6 /64 gets five calls per rolling minute and 30 per
UTC day. Two requests per network and six total can run concurrently.
SQLite stores keyed network hashes, rotating daily salts, timestamps, and
amounts in whole micro-euros.
The next reservation removes expired records.

`DAILY_CENTS=100` sets a shared daily budget of €1. Before each call,
including summaries, tool follow-ups and JSON repairs, the server reserves the context
window at the highest input rate plus the requested chat output limit.
When summaries are enabled, the server reserves the larger of the two model budgets for each attempt.
Audio reserves 30 seconds. Without rates, the reservation is one cent.
The server replaces each reservation with the reported price or estimate,
rounded up to a whole micro-euro. Interrupted calls and calls without a
usable price keep their reservation. Every attempt still counts toward the
network limit. Existing one-cent entries keep their value after an upgrade.

Set a hard spending limit at the gateway. Fees and differences between
configured and actual rates can push a call above its reservation.
The server checks the same context estimate as the browser before reserving
quota. Tokenization varies by model, so a gateway can still reject an estimate.

Each demo request has a 45-second deadline. Agent allows three turns, or five
with discovery enabled. Summary calls share the same quota. When the network
has one call left, the agent skips optional summaries and asks for a final
answer without tools. Concurrent requests can still exhaust shared limits. Text generation allows up to 1,024 output tokens per call.
