<p align="center">
  <img src="./assets/logo.svg" alt="" width="80" />
</p>

# Nessi

Nessi is a minimal TypeScript library for calling models and building agents.
It includes a streaming agent loop, typed tools, approval requests and a
session store you can back with your own database.

[API guide](packages/nessi/README.md) · [Examples](packages/nessi/README.md#quick-start) · One runtime dependency ([Zod](https://zod.dev/))

```sh
bun add @k2b/nessi
```

The workspace examples use the 3.0 API. Check the [2.x migration notes](packages/nessi/README.md#upgrading-from-2x) and the [migration guide for durable agents](packages/nessi/MIGRATION-3.md) before upgrading.

## Pick an API

| Task | API |
| --- | --- |
| Generate text or stream a chat | [`complete()` or `provider.stream()`](packages/nessi/README.md#provider-only-usage) |
| Extract structured data | [`nessi.structured()` and a Zod schema](packages/nessi/README.md#structured-output) |
| Let an agent call your code | [`nessi()` and `defineTool()`](packages/nessi/README.md#quick-start) |
| Manage context and discover tools | [Optional built-ins](packages/nessi/README.md#built-in-tools) from `@k2b/nessi/tools` |
| Route a ticket or score an input | [`systemOneDecision()`](packages/nessi/README.md#decision-models) |
| Transcribe a recording | [`openAICompatibleTranscription()`](packages/nessi/README.md#audio-transcription) |
| Show a transcript as someone speaks | [`vllmRealtimeTranscription()`](packages/nessi/README.md#live-transcription) |

## Give an agent a tool

Give the agent a clock set to Tokyo time. Use an
[OpenAI-compatible model](packages/nessi/README.md#chat-gateways) with tool support.

```ts
import { memoryStore, nessi } from "@k2b/nessi";
import { openAICompatible } from "@k2b/nessi/ai";
import { getTime } from "@k2b/nessi/tools";

const loop = nessi({
  provider: openAICompatible({
    name: "gateway",
    baseURL: process.env.BASE_URL!,
    apiKey: process.env.API_KEY,
    model: process.env.MODEL!,
  }),
  store: memoryStore(),
  tools: [getTime({ timeZone: "Asia/Tokyo" })],
  input: "Is it past noon in Tokyo?",
});

for await (const event of loop) {
  if (event.type === "block_end" && event.block.type === "text") {
    console.log(event.block.text);
  }
  if (event.type === "issue") console.error(event.issue.message);
}
```

## When a run spans multiple requests

An agent can look up an order now and wait for a person to approve a refund.
The worker that receives the approval might be different from the one that
requested it.

- **Session history.** Replace `memoryStore()` with a `SessionStore` that
  implements `load` and `append`. Nessi stores messages, tool calls and results.
- **Approval and recovery.** Your app verifies the decision and resumes the
  loop from the store. If an unsafe server tool may already have run, Nessi reports
  `not_returned` instead of repeating it. See [how to record when a tool starts](packages/nessi/README.md#recovery-and-approvals).
- **Usage.** Each `loop_end` includes timing and any token counts the
  provider returned for that run. Your app applies prices and budgets.

For longer sessions you can [compact the history](packages/nessi/README.md#compaction),
[steer a running agent](packages/nessi/README.md#steering) or
[change the available tools between turns](packages/nessi/README.md#dynamic-tools).

## Development

```sh
bun install
bun run typecheck
bun run test
bun run build:nessi
```

The library lives in `packages/nessi`. The [browser playground](packages/showcase/README.md) runs separately.

Install the [Nessi skill](skills/nessi/SKILL.md) with
`bunx skills add https://github.com/k2b-dev/nessi`.

## Upgrading

Replace `@valentinkolb/nessi` with `@k2b/nessi` in dependencies and imports.
Read the [1.3.x migration notes](packages/nessi/README.md#upgrading-from-13x)
before resuming existing sessions. The last version of the retired
`nessi-ui` client is tagged `nessi-v0.19.0`.
