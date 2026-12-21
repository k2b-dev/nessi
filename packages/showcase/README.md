# Nessi Playground

The [hosted Playground](https://nessi.k2b.dev/) runs a released build.
This SolidJS app uses the workspace version of `@k2b/nessi`. The instructions
below describe the current source, which can differ from the hosted build.
**Agent** keeps the conversation.
Open **Tools** to see which tools the agent can use. **Enabled** means you
allow a tool. **Loaded** means its definition is in the current model context.
New chats start with `search_tools` and `load_tools`. The agent can load any
enabled tool by name. It stays loaded while the load result is in the active
history. Disabling a tool removes it immediately. Turn off **Load tools on
demand** to send all enabled tools directly instead.
Models without tool support use plain chat. **Generate** starts with a JSON schema for a
title and summary. **Decision** shows the probabilities for each answer.

After an **Agent** reply, the empty composer can suggest a follow-up.
Press **Tab** or tap **Use suggestion** to edit it before sending. Press
**Esc** or start typing to dismiss it. The suggestion uses one extra call to
the same model and counts toward your budget. It receives excerpts of the
last message and reply, without attachments or tool results. Turn it off
under **Settings → General → Follow-up suggestions**.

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
`API_KEY` is already set. Replace the example URL, rates and IDs with values from
your gateway.

```sh
export BASE_URL=https://gateway.example.com/v1
export CHAT_MODELS='[{"id":"chat","name":"Chat","rates":{"input":1,"output":2}}]'
export TRANSCRIPTION_MODELS='[{"id":"voice","name":"Voice","rates":{"input":0,"output":0,"second":0.00003}}]'
export DECISION_MODELS='[{"id":"decision","name":"Decision","rates":{"input":1,"output":0}}]'
```

- `BASE_URL` and `API_KEY` are the default gateway credentials. Remote gateways require HTTPS.
  Local development also accepts HTTP on localhost, 127.0.0.1 and [::1]. You can also pipe the key to `bun run start --key-stdin`.
  Keep the key out of Vite, the image, and the model lists.
- `CHAT_MODELS` requires at least one OpenAI-compatible chat model for Agent
  and Generate. The first ID in each list is the default. The server rejects
  unlisted models before counting a call.
- `TRANSCRIPTION_MODELS` uses OpenAI-compatible file transcription.
  `DECISION_MODELS` uses System One. Omit either list if the gateway lacks
  that API. The browser then offers to connect a personal provider for it.
- If System One runs on a separate gateway, set `DECISION_BASE_URL` (including
  `/v1`) and `DECISION_API_KEY` together with `DECISION_MODELS`. Only Decision
  requests use these credentials.
- For a separate transcription gateway, set `TRANSCRIPTION_BASE_URL` and
  `TRANSCRIPTION_API_KEY` together with `TRANSCRIPTION_MODELS`. With no
  overrides, file transcription uses the default gateway. Every gateway
  shares the same daily budget.

Each list requires a JSON array with unique IDs, public display names
and rates, even if the gateway reports prices. For example, to enable image input for one model, set

```sh
export CHAT_MODELS='[{"id":"example-chat","name":"Example chat","reasoningEffort":"low","limits":{"window":65536,"modelWindow":1048576,"output":4096,"vision":true,"tools":true,"json":true},"rates":{"input":0.09,"output":0.314}}]'
```

Set `reasoningEffort` per model in `CHAT_MODELS` to send `reasoning_effort`
for chat, generation and summaries. A separate summary model uses its own
setting. Choose a level your gateway supports from `none`, `minimal`, `low`,
`medium`, `high`, `xhigh` and `max`. Omit the field for the provider default.

Without explicit limits, chat models use an 8,192-token context estimate and up to 4,096 output tokens.
Tools and JSON default to enabled and image input defaults to off.
In JSON, `limits.window` sets the demo's token budget for context checks
and compaction. Include the output allowance in this value.
The optional `limits.modelWindow` describes the model's full capacity. It must
be at least as large as `window`. The ring shows both when the demo uses less.

### Prices

If the gateway reports a monetary amount in its response, set both variables
below. The example assumes `usage.billing.total` contains euro cents.

```sh
export COST_FIELD=billing.total
export COST_UNITS_PER_EUR=100
```

The field path starts inside `usage`. Use 1 for euros or 1000000 for
micro-euros. This mapping applies only to models on `BASE_URL`. Leave both variables
unset if the gateway uses different currencies or undocumented units.
For separate gateways use `DECISION_COST_FIELD` and
`DECISION_COST_UNITS_PER_EUR`, or `TRANSCRIPTION_COST_FIELD` and
`TRANSCRIPTION_COST_UNITS_PER_EUR`. For example, when Cortecs reports
micro-euros before tax in `usage.cost_details.total_cost_excl_tax`,
set the field to `cost_details.total_cost_excl_tax` and the divisor to
`1000000`. Verify the units against your account. Nessi estimates missing
prices from the configured model rates.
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

The tag `playground-v5.0.0` builds `ghcr.io/k2b-dev/nessi-playground:5.0.0`
for Linux on AMD64 and ARM64. Pin the image digest for deployment. The
Playground and the npm package have separate release tags.

Build from the repository root. This example uses a key already present in the
environment and binds only to the loopback interface.

```sh
docker build -f packages/showcase/Dockerfile -t nessi-showcase .
docker run --rm -p 127.0.0.1:3988:3988 -v nessi-quota:/data \
  -e BASE_URL -e API_KEY -e CHAT_MODELS -e TRANSCRIPTION_MODELS -e DECISION_MODELS \
  -e DECISION_BASE_URL -e DECISION_API_KEY \
  -e DECISION_COST_FIELD -e DECISION_COST_UNITS_PER_EUR \
  -e TRANSCRIPTION_BASE_URL -e TRANSCRIPTION_API_KEY \
  -e TRANSCRIPTION_COST_FIELD -e TRANSCRIPTION_COST_UNITS_PER_EUR \
  -e COST_FIELD -e COST_UNITS_PER_EUR -e DAILY_CENTS -e NETWORK_DAILY_CENTS nessi-showcase
```

Run one replica with persistent storage for `QUOTA_DB` (`quota.sqlite` locally
or `/data/quota.sqlite` in Docker). Set `TRUST_PROXY=1` only behind a trusted
reverse proxy that sets the rightmost `X-Forwarded-For` address. Restrict
direct access to the upstream port. Preserve the public `Host` header including
any nonstandard port. The server checks it against the browser's `Origin` and
rejects mismatches with HTTP 403. For nginx, set `proxy_set_header Host $http_host;`.

Forward both `/api/chat` and `/api/tool` to the same process. Disable response
buffering for the chat stream and allow at least 175 seconds of idle time.
The browser must receive the approval request before the server can continue.

## Browser tools

Run the default Agent prompt to check the UTC clock, calculate today's
progress, plot the result, and download `day-progress.json`. Nessi pauses for a
client tool request. The Playground asks for approval in the chat. Select
**Show code** to review the JavaScript. **Run once** approves just that script.
**Allow for this run** also approves subsequent scripts for this request.
A new message requires fresh approval. **Decline** blocks scripts for the rest of the run.
Escape closes the code view or declines the request. **Stop** cancels the run.

With on-demand loading enabled, start a new chat to see how the agent
finds tools. It can search several capabilities in one `search_tools` call
with `{ "query": ["time", "javascript", "chart", "file"] }`, then use
`load_tools` to load the tools it needs. It can reuse them in follow-up
requests while the load result remains in the active history.

The agent can use `run_javascript`, `context` and `sample_orders`. Open **Tools**
to check which tools are enabled and loaded.

### Local data and JavaScript

In Agent, drop a UTF-8 CSV, TSV, JSON, TXT, Markdown or Excel XLSX file onto
the composer. The chat model gets file names, sizes, a preview of the first
row of each table and worksheet names. Hover over a file chip, focus it or
tap it to check for private data before sending. Long previews show counts
instead. The chip moves to your message when you send it. The file stays
available for follow-up questions until you remove it or reload the tab.
Use the remove button on a download to discard a generated file. Ask the
agent to delete a temporary file with `files.delete(name)`.

Approved scripts can read the files in this chat. Successful changes take
effect immediately. Results go straight to the model and may include file
contents.

For example, ask the agent to sum the amount column by country. It can
compute the totals, draw a chart and prepare a download in one call.

```js
const totals = Object.create(null)
for (const row of files.open("sales.csv").rows()) {
  totals[row.country] = (totals[row.country] ?? 0) + Number(row.amount)
}
plot.bar("Revenue in EUR", totals)
files.create("totals.json", JSON.stringify(totals))
return totals
```

| API | Behavior |
| --- | --- |
| `files.list()`, `files.open(name)` | List file metadata or open one file by its exact name. |
| `file.text()`, `file.json()` | Read UTF-8 text or parse JSON up to 2 MiB. |
| `file.rows()` | Iterate CSV, TSV or the first worksheet by column name. CSV values are strings. |
| `file.sheets()`, `file.rows({ sheet: "Sales" })` | List sheets or read one by name. Excel cells use stored values, including cached formula results and numeric date serials. |
| `files.create(name, text)` | Save UTF-8 text and attach a download. Use a unique name without a path. |
| `files.create(name, text, { temporary: true })` | Save a scratch file without a download card. Reopen it from this or a later script. |
| `files.delete(name)` | Remove a generated file and its download. Uploads are read-only. |
| `plot.bar(title, data)`, `plot.pie(title, data)`, `plot.line(title, data)` | Pass up to 20 label and number pairs as an object. |
| `ui.render({ title, html, css, js })` | Show an interactive preview in the chat. CSS and JavaScript are optional. |
| `diff(before, after)` | Compare strings of up to 8,000 characters each. |
| `Date`, `Math` | Use standard JavaScript for time and calculations. |

The browser streams CSV in chunks. Each chat can hold 12 files totaling
128 MiB, including up to 24 MiB of XLSX (96 MiB of unpacked workbook data
per file) and 8 MiB of generated text (2 MiB per file). Local files, charts and
text comparisons disappear on reload or chat deletion. Download anything you
want to keep and review it before opening it.

Each approved script runs in a fresh QuickJS worker without access to the
network, page, browser storage or other files. The JavaScript heap is
limited to 24 MiB. Scripts get 1.5 seconds, or 20 seconds with local files.
The worker stops after 4.5 or 24 seconds respectively, including startup.
Code can contain up to 16,000 characters and JSON results up to 4,000.

The model receives the result or a failure message. Declining a request
blocks further scripts in that run. With a direct connection, the browser
handles the entire exchange. For the shared demo, the server sends a
single-use ID with the code and accepts the reply from the same network
and page origin through `POST /api/tool`. Pending requests live in memory
until answered, cancelled, or expired. Opening a saved chat never reruns
code or starts a download.

### Interactive previews

Try asking the agent to build a small game you can play in the chat.
After approval, the outer QuickJS script can call `ui.render` with strings.

```js
ui.render({
  title: "Fish counter",
  html: '<button id="fish">Catch a fish</button>',
  css: "body { display: grid; place-items: center }",
  js: `
    let count = 0
    const button = document.querySelector("#fish")
    button.onclick = () => { button.textContent = "Fish " + ++count }
  `
})
return "Counter ready"
```

The preview runs in a separate sandboxed frame with an opaque origin.
The frame supplies a title bar and sets both `html` and `body` to 100% width
and height. Use the full viewport and keep controls visible when it resizes.
Text defaults to dark on white in light mode and light on black in dark mode.
Inherit those colors or set both text and background for good contrast.
The preview follows the Playground theme via `prefers-color-scheme`.

Its JavaScript can use the DOM and canvas inside the frame. It has no
direct access to the Playground, chat files, provider keys, or QuickJS APIs.
Keep the preview self-contained. Use `addEventListener` in `js` instead of inline
event attributes. The sandbox blocks fetch, WebSockets, embedded frames and
external scripts. Pass up to 65,536 characters of HTML, CSS, and JavaScript
combined. The QuickJS time and memory limits apply to the outer script.
A running preview continues until you stop it or leave the chat.

Select **Code** to inspect the source. Expand the preview to use more space
or restart it to reset the app. With local history enabled, the browser
keeps the most recent previews within a limit of 262,144 UTF-16 code units.
This includes data embedded by the outer script. The Playground warns when
older previews will only be available in the current tab. Reopen
the chat and select **Start preview** to run that source again. This leaves
files untouched and makes no model call.

## Context and attachments

Open **Settings** to choose a theme, configure local history, edit prompts
or manage providers and spending. **Settings → Prompts** saves changes to the
system, compaction and follow-up prompts in this browser, even with local
history off. Reset a prompt to restore its default. The default follow-up
prompt asks for a natural next step. It suggests features such as charts or
interactive previews when they help. If the model has no useful suggestion,
the composer keeps its usual placeholder.

Each connection has a model type. Set the context window and output
limit in tokens for chat models and enable only the capabilities they support.

The ring next to **Run** estimates the next chat input, including the draft.
It uses UTF-8 length and an allowance for images. The response details show
provider-reported usage when available. Set the actual model limit for a direct connection.

After two exchanges, choose **Compact context** to summarize the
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
requests, the runtime meter and the summary model. New preferences enable
the meter, automatic compaction at 85% and agent-requested compaction.
The latter requires the context tool. Saved choices take precedence.

**Keep recent** applies to manual, automatic, and agent-requested summaries.
It targets 20% of the chat model's window by default. Choose 0% to keep
only the latest exchange or the protected part of a long task. The estimate
changes with the chat model. Nessi keeps tool calls with their results and
leaves at least one older exchange to summarize in a short chat.
Automatic summaries cap this target at half the trigger threshold so that
new turns have room. Manual and agent-requested summaries use the full target.

A summary uses the chat model
unless you choose another demo model or a connected browser profile at the
same endpoint. A direct chat never sends a summary to the demo server.
Use **Settings → Prompts** for extra summary instructions.

To test discovery, ask the agent to load JavaScript and
multiply 141 by 47. For a larger result, ask for the sample orders and inspect
the tool output. Set the threshold to 10% and Keep recent to 5% to test automatic summaries
in a short demo chat. The ring estimates input tokens, and the library
independently estimates the active provider request before each turn.

Drop images and documents onto the composer or select them with **+**.
Agent uses the local workspace above for text and tabular data. You can
also send up to three PDFs and images of 8 MB each. Generate accepts TXT,
Markdown, CSV, and JSON as direct attachments too. Extracted text and
file metadata share an 8,000-character limit. Scanned PDFs need text recognition first. For models with image
input, the browser resizes PNG, JPEG, and WebP files to at most 1,280 pixels
on the longest side and encodes them as JPEG. The combined image payload
is limited to 700,000 base64 characters. Direct attachments go with the current request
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
Review the transcript in the draft before sending it with **Send**.

Choose a transcription model or connect your own endpoint under **Settings →
Providers → Dictation**. Both input methods use file transcription.

## Requests and storage

The [privacy notice](public/privacy.html) describes the K2B demo. Before
hosting your own instance, replace it and the legal notice links in
`src/settings.tsx` with your own details. Check the actual hosting logs,
model routes, retention periods, transfer safeguards, and legal bases for
processing and browser storage before making the site public.

- The demo sends requests through the Bun server. It accepts the configured model
  catalog and streams results as newline-delimited JSON. During a chat,
  activity events indicate when the model is thinking, preparing a tool call,
  or writing JavaScript. These events carry only a status label. The browser
  keeps them out of history. Providers that send no intermediate events may
  go straight from waiting to the answer. Agent includes up to
  60 recent exchanges. The serialized history and new prompt share
  a 224 KiB limit. The context inspector reports omitted exchanges.
  The system prompt, optional summary and attachments have separate limits.
- Custom providers receive requests directly over HTTPS.
  Providers must allow the page origin and the Authorization header via CORS.
  Connection testing reads the model catalog. Chat and file uploads use OpenAI-compatible
  APIs. Decision uses the System One protocol.
- The API key stays in memory until you reload or remove the connection.
  Remembering a provider saves its name, URL, model, capabilities, rates, and cost mapping.
  Local history keeps the last 30 sessions, including filenames and sent messages.
  With **Local history** off, new sessions stay in browser memory until you
  leave them. Each agent request rebuilds a temporary Nessi store from the
  active context. Replies that hit the output limit stay in context so you
  can ask the agent to continue. Failed or cancelled turns are skipped.
- The browser converts audio to 16 kHz mono PCM. The app does not save audio
  or create a history entry for an unsent transcript.
- The browser tracks direct spending per call. A monthly budget requires
  model rates and pauses subsequent calls once the limit is reached.
  Missing usage, concurrent tabs and other devices can leave gaps.

## Demo limits

The header shows the remaining demo budget in cents for network limits
below €1 and in euros for higher limits, including €1. Select it to open
**Usage & policies**. Direct connections use their own provider limits.

`NETWORK_DAILY_CENTS=2` gives each IPv4 address or IPv6 /64 a daily budget
of €0.02. People sharing a network share its budget. The browser shows
the smaller of the remaining network and shared budgets. Both reset at
00:00 UTC. A positive balance in both budgets allows the next call.
The quota endpoint returns `remainingMicros` and `limitMicros` in micro-euros.

Each network can make 60 model calls per rolling minute. A tool runs
without using a call. Asking the model to process its result uses one.
Two requests per network and six in total can run concurrently.
One JavaScript approval per network and three in total can wait at a time.
SQLite stores keyed network hashes, rotating daily salts, timestamps, and
amounts in whole micro-euros.
The next call removes expired records.

`DAILY_CENTS=100` sets a shared daily budget of €1. Both limits use positive
whole cents. Before each call, including summaries, tool follow-ups and
schema repairs, the server checks the balance. A request can use the full
output allowance while credit remains. Calls already in progress can
take spending above the daily limit. Set a hard cap at the gateway.

Nessi supplies the last known usage for each attempt, including interrupted
streams. A timeout or cancellation after dispatch can incur an input
estimate even before the first output token. The demo charges the
reported euro amount when available, otherwise
Nessi's estimate, rounded up to a whole micro-euro. A call without either
price still counts toward the minute limit. Configure rates for every model
to cover missing gateway prices. Existing one-cent entries keep their value.
The browser and server also check the model's context window. Tokenization
varies by model, so a gateway can still reject the estimated input size.

Agent requests can run for up to five minutes and 50 model turns. Other
requests have a 45-second timeout. Each approval expires after 90 seconds
or when the request ends. Summary calls share the same budget.
The agent reserves the last turn for an answer without tools. When the
minute limit leaves just one call, it also skips optional summaries. Concurrent requests can still exhaust shared limits.
Text generation allows up to 4,096 output tokens per call. Summaries use at most
1,024. Set a lower per-model limit with `limits.output`.
