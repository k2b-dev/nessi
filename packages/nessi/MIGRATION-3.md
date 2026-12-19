# Migrating a durable agent from 2.x

See the [2.x migration notes](README.md#upgrading-from-2x) and the
[context changes in 4.0](README.md#upgrading-from-30).
Upgrade the session adapter before switching on the new context features.
Test with a copy of a session containing both completed and pending tools.

1. Replace the former `compact` callback with `context.compaction`. A resolver returns
   summary settings and receives a cancellation signal. The library selects the
   checkpoint and validates the completion. Use a fixed threshold outside
   the resolver. The default is 85% of the model window.
2. Persist each `AppendOptions` field. Commit the summary and its `retained`
   user inputs in one operation with the active checkpoint. Preserve
   `steering` on messages. Existing tool records without a ref are readable
   but unavailable to the context tool until the store assigns stable refs.
3. Restrict store reads and visibility changes to the current principal and
   session. Resolve the authorized tool catalog every turn. Preserve approval,
   idempotency, start markers and the original tool results across a restart.
4. Keep accounting around every provider call, including the summary provider.
   Merge completed invocation aggregates once. A resumed tool attempt has
   `resumed: true`. A failed settings lookup has `requested: false`.
   Neither represents another model bill.
5. Replay a stopped summary, stale access, an interrupted tool, an overflow and
   an approval on a second worker. Confirm the original history is recoverable
   and each paid request is counted once.

## Cloud integration

Cloud currently pins 2.0.0. Changing the version alone will break the build.

- In `compaction.ts` return the configured summary provider and prompt from
  a settings resolver. Preserve quota attribution and structured run telemetry
  on the provider wrapper. Pass the chosen output limit and reasoning settings.
- In `executor.ts` migrate both the chat loop and standalone operation.
  Check `compaction_end.applied` before marking a summary complete. Update
  the authoring budget wrapper in `code-authoring-turn.ts`. Preserve the 75%
  policy with an allowance for output. Set `context.keepRecentRatio` for the
  desired share of the main model window.
- In the session adapter route summary appends to the existing transactional
  `compactMessages` operation. Preserve visibility checks, plan metadata,
  original messages and retained user inputs. Support stable references and
  visibility before registering the context tool.
- Keep the existing capability catalog, permission checks and durable load
  state. Register only one pair of search and load tools. Review the new
  meter fields for acceptable disclosure before enabling them.
