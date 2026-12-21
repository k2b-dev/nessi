# Migrating from Nessi 4 to 5

The meaning of `usage.cost` changes in this release. Update producers and
consumers together, including any code that reads stored assistant messages.

| In 4.x | In 5.x |
| --- | --- |
| Mapped gateway charge in `usage.cost` | `usage.reportedCost` |
| File transcription charge in `result.cost` | `result.usage?.reportedCost` |
| Application multiplies token counts by rates | Set `pricing` and read `usage.cost` |
| Application wraps the stream to check a balance | Set `hooks.beforeRequest` and `hooks.afterRequest` |
| Exhaustive switch over loop endings | Handle `"blocked"` and optional `event.meta` |
| Exhaustive switch over assistant stop reasons | Handle `"blocked"` on a turn stopped by policy |

1. Keep your existing `readCost` field mapping and currency conversion.
   Configure `pricing` separately. Use `inputPerMillion`, `outputPerMillion`
   and optional cache rates, or `audioPerSecond` for audio.
2. Pick the price source for each ledger. A reference price can be in credits
   while the gateway bills euros. Keep existing entries and price snapshots.
   When loading a known 4.x record, interpret its old mapped price as a
   reported charge. Never infer the record version from a missing field.
3. Check policy in `beforeRequest`. Return nothing to allow the request,
   `{ action: "continue", request }` to replace it, or
   `{ action: "stop", meta }` to block it. Catch `RequestBlockedError` for
   direct calls and structured output. A blocked summary stops the loop.
4. Record each attempt once in `afterRequest`, keyed by `requestId`.
   Inspect usage on failed and interrupted calls too. Keep unavailable prices
   unknown. Loop totals already include compaction. Avoid booking them again.
5. Test a zero balance, a small positive balance, simultaneous calls,
   a schema repair, cancellation and a failed summary. With a positive-balance
   policy, the last request may take spending over the limit.

No change to the session store interface is required. The application owns
the spending ledger and the policy for shared accounts.

[Pricing and request hooks](README.md#usage-and-reported-costs)
