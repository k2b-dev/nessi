<p align="center">
  <img src="./assets/logo.svg" alt="" width="80" />
</p>

# Nessi

Nessi is a small, framework-agnostic TypeScript library for calling models and
building agents. Stream text and tool calls, extract typed data from a
document, or pause an agent for approval. [Zod](https://zod.dev/) is the
only runtime dependency.

[Try the playground](https://nessi.k2b.dev/) · [API guide](packages/nessi/README.md)

```sh
bun add @k2b/nessi
```

## Feature overview

| Feature | How it works |
| --- | --- |
| [Text and chat](packages/nessi/README.md#provider-only-usage) | Get a complete reply with `complete()` or read it as it arrives with `provider.stream()`. |
| [Structured output](packages/nessi/README.md#structured-output) | Give `nessi.structured()` a Zod schema and get a typed result. |
| [Tools and approvals](packages/nessi/README.md#recovery-and-approvals) | Define a tool with `defineTool()`. Decide which actions need a person’s approval. |
| [Context management](packages/nessi/README.md#compaction) | Summarize older messages or let the agent [hide and reread tool results](packages/nessi/README.md#built-in-tools). |
| [Usage and cost](packages/nessi/README.md#usage-and-reported-costs) | Compare estimates with gateway charges, including summaries and audio. |
| [Decisions](packages/nessi/README.md#decision-models) | Route a ticket, answer a yes/no question, or score an input with a System One model. |
| [Transcription](packages/nessi/README.md#audio-transcription) | Transcribe an audio file or [stream live audio](packages/nessi/README.md#live-transcription) to a vLLM server. |

## Agent loop with a typed tool

Suppose a customer asks whether their order has shipped. Give the agent a
tool that can look up the order by ID. Here’s a version you can run with
one hardcoded order.

```ts
import { defineTool, memoryStore, nessi } from "@k2b/nessi";
import { openAICompatible } from "@k2b/nessi/ai";
import { z } from "zod";

const lookupOrder = defineTool({
  name: "lookup_order",
  description: "Look up the shipping status of an order.",
  inputSchema: z.object({ orderId: z.string() }),
}).server(async ({ orderId }) => {
  if (orderId === "A17") return { status: "shipped", carrier: "DHL" };
  return { status: "unknown" };
});

const loop = nessi({
  provider: openAICompatible({
    name: "gateway",
    baseURL: process.env.BASE_URL!,
    apiKey: process.env.API_KEY,
    model: process.env.MODEL!,
  }),
  store: memoryStore(),
  tools: [lookupOrder],
  maxTurns: 3,
  input: "Has order A17 shipped yet?",
});

for await (const event of loop) {
  if (event.type === "block_end" && event.block.type === "text") {
    console.log(event.block.text);
  }
  if (event.type === "issue") console.error(event.issue.message);
}
```

To try it, run `bun add zod` for the schema import and set `BASE_URL`,
`API_KEY`, and `MODEL` for an [OpenAI-compatible endpoint](packages/nessi/README.md#chat-gateways)
with tool support. For a different chat protocol, implement the
[`Provider` interface](packages/nessi/src/ai/types.ts).

## Tool approvals and recovery

Looking up an order is safe to repeat. Issuing a refund twice is expensive.

Set `needsApproval: true` on the refund tool. Nessi pauses and emits a
`tool_action_request`. Your app shows the amount to a person who can approve
the refund and sends the decision back to the loop.

If approval might arrive tomorrow, replace `memoryStore()` with a
[`SessionStore`](packages/nessi/README.md#store-contract-for-context-management)
backed by your database. Implement `markToolStarted()` so a new worker can
tell whether the tool was still waiting for approval when the first worker
stopped. If the refund might already have gone through, Nessi reports
`not_returned` by default. Check the payment provider before retrying.

[Approval and recovery guide](packages/nessi/README.md#recovery-and-approvals)

## Request hooks and budgets

**Nessi tracks usage and estimates costs. Your application decides when to stop.**

For a daily allowance, let each call start while the user has credit.
Set `pricing` on the provider and pass these hooks to `nessi()`. Here,
`ledger` is your application's daily spending record for one user.

```ts
import type { ProviderRequest, RequestHooks } from "@k2b/nessi";

const hooks: RequestHooks<ProviderRequest, { reason: "daily_limit" }> = {
  async beforeRequest() {
    if ((await ledger.remainingToday()) <= 0) {
      return { action: "stop", meta: { reason: "daily_limit" } };
    }
  },
  async afterRequest({ requestId, usage }) {
    const charge = usage?.reportedCost ?? usage?.cost;
    if (charge?.currency === "EUR") await ledger.recordOnce(requestId, charge.amount);
  },
};
```

This example assumes both prices use euros. Nessi estimates spending on a best-effort basis.
A running call can take spending over the limit, and several calls can run
at once. The next request ends the loop with `reason: "blocked"`.
[Pricing and hook reference](packages/nessi/README.md#usage-and-reported-costs)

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

In Nessi 5, `usage.cost` uses your configured rates. Gateway charges move
to `usage.reportedCost`. See the [4.x migration guide](packages/nessi/MIGRATION-5.md).

Nessi 4 groups [context options](packages/nessi/README.md#upgrading-from-30)
under `context`. Move the top-level options there when upgrading from 3.0.

For 2.x, read the [3.0 changes](packages/nessi/README.md#upgrading-from-2x)
and the [migration guide for durable agents](packages/nessi/MIGRATION-3.md).

Replace `@valentinkolb/nessi` with `@k2b/nessi` in dependencies and imports.
Read the [1.3.x migration notes](packages/nessi/README.md#upgrading-from-13x)
before resuming existing sessions. The last version of the retired
`nessi-ui` client is tagged `nessi-v0.19.0`.

## Why the name?

Nessi is a minimal agent harness. If you spot a monster in the loop, please open an issue.
