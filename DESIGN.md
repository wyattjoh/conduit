# Conduit Bootstrap Design

Ticket 01 establishes the smallest useful vertical slice: a validated declarative source-to-route-to-recording-action configuration, a synthetic receipt boundary, durable SQLite state, and an operator CLI.

## Boundaries

- Configuration is parsed into a normalized v1 document before the application opens the processing path.
- Routing computes the canonical identity `provider/repository/ref/SHA/state` by URI-encoding each component before joining it, then derives deterministic action-plan IDs.
- The injected GitHub source provider returns branch-head and required-check observations; application code evaluates checks for the exact SHA before routing.
- The relay is split into a stable `src/relay.ts` facade, shared `src/relay-contract.ts` and `src/relay-validation.ts` policy modules, `src/relay-mailbox.ts` durable storage, `src/relay-webhook.ts` Worker request handling, and `src/relay-client.ts` HTTPS transport. The request seam verifies GitHub signatures over raw bytes, normalizes only bounded envelope fields, and exposes authenticated repository/ref-partitioned reads and cumulative per-partition acknowledgments through a SQLite-backed Durable Object mailbox.
- `ConduitApplication.ingestRelayBatch` validates ordered response cursors, persists relay receipts through the existing receipt ledger before acknowledging the remote cursor, and acknowledges only the last receipt actually ingested on normal reads; replay reads are observational and never acknowledged. Newly accepted receipts can trigger one forced exact-check poll through the same serialized source queue, while replayed receipts remain locally idempotent.
- The event ledger is authoritative for receipts, canonical events, source cursors, action plans, attempts, leases, and bounded outcomes; opaque cursor values are redacted from operator projections.
- `ActionExecutor` is the public execution seam. The recording executor is deliberately replaceable; the default registry also dispatches configured GitHub or Forgejo workflows through one provider-neutral contract and independently scoped execution-time secret resolvers.
- The CLI reads JSON and prints read-only JSON projections; it does not mutate configuration.

## Durability rules

Receipt insertion, canonical-event insertion, action-plan insertion, and a successful polling cursor occur in one SQLite transaction. A receipt identifier is idempotent, while distinct receipts for the same green revision remain visible with their observation path and provider delivery identifier. The canonical event and action plan have stable identities, so webhook-triggered and scheduled observations cannot create duplicate work. A failed poll updates only bounded source-health evidence and preserves the last successful cursor. Action plans retain route IDs, bounded attempt history, and correlation evidence linking receipts, canonical events, actions, attempts, and external run identities.

A worker claims one action at a time. The SQLite ledger grants one writer-process lease, and active action leases are renewed while external execution is in flight. Claims have leases and attempts. On startup or before a new claim, expired running leases return to the queue. Executor completion checks the lease owner before recording an outcome. Failed attempts are bounded by the configured retry policy; read-only inspection can omit the writer lease.

## Phase boundary

The bootstrap action set now includes `record` and provider-neutral `workflow-dispatch` actions targeting GitHub or Forgejo. Workflow actions persist only bounded target/input configuration and a named secret reference. The selected forge adapter receives its credential only during execution, records known `not-sent` versus `unknown` external effects, and reconciles uncertain dispatches before retry. GitHub polling uses an injected provider boundary, persists conditional cursors, and exposes interval-aware due polling plus a recurring timer seam. Accepted relay receipts force one exact-check poll without reusing a stale conditional cursor; scheduled polling remains the configurable five-minute recovery path. The Cloudflare relay is independently described by Alchemy and uses a named SQLite Durable Object mailbox partitioned by repository/ref; host reconciliation, agent execution, and dashboard serving remain later delivery phases.
