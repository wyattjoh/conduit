# Conduit Bootstrap Design

Ticket 01 establishes the smallest useful vertical slice: a validated declarative source-to-route-to-recording-action configuration, a synthetic receipt boundary, durable SQLite state, and an operator CLI.

## Boundaries

- Configuration is parsed into a normalized v1 document before the application opens the processing path.
- Routing computes the canonical identity `provider/repository/ref/SHA/state` by URI-encoding each component before joining it, then derives deterministic action-plan IDs.
- The injected GitHub source provider returns branch-head and required-check observations; application code evaluates checks for the exact SHA before routing.
- The event ledger is authoritative for receipts, canonical events, source cursors, action plans, attempts, leases, and bounded outcomes; opaque cursor values are redacted from operator projections.
- `ActionExecutor` is the public execution seam. The recording executor is deliberately replaceable; the default registry also dispatches configured GitHub or Forgejo workflows through one provider-neutral contract and independently scoped execution-time secret resolvers.
- The CLI reads JSON and prints read-only JSON projections; it does not mutate configuration.

## Durability rules

Receipt insertion, canonical-event insertion, action-plan insertion, and a successful polling cursor occur in one SQLite transaction. A receipt identifier is idempotent, while distinct receipts for the same green revision remain visible. The canonical event and action plan have stable identities, so repeated observations cannot create duplicate work. A failed poll updates only bounded source-health evidence and preserves the last successful cursor.

A worker claims one action at a time. The SQLite ledger grants one writer-process lease, and active action leases are renewed while external execution is in flight. Claims have leases and attempts. On startup or before a new claim, expired running leases return to the queue. Executor completion checks the lease owner before recording an outcome. Failed attempts are bounded by the configured retry policy; read-only inspection can omit the writer lease.

## Phase boundary

The bootstrap action set now includes `record` and provider-neutral `workflow-dispatch` actions targeting GitHub or Forgejo. Workflow actions persist only bounded target/input configuration and a named secret reference. The selected forge adapter receives its credential only during execution, records known `not-sent` versus `unknown` external effects, and reconciles uncertain dispatches before retry. GitHub polling uses an injected provider boundary, persists conditional cursors, and exposes interval-aware due polling plus a recurring timer seam; relay, host reconciliation, agent execution, and dashboard serving remain later delivery phases.
