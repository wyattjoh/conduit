# Conduit Bootstrap Design

Ticket 01 establishes the smallest useful vertical slice: a validated declarative source-to-route-to-recording-action configuration, a synthetic receipt boundary, durable SQLite state, and an operator CLI.

## Boundaries

- Configuration is parsed into a normalized v1 document before the application opens the processing path.
- Routing computes the canonical identity `provider/repository/ref/SHA/state` by URI-encoding each component before joining it, then derives deterministic action-plan IDs.
- The event ledger is authoritative for receipts, canonical events, action plans, attempts, leases, and bounded outcomes.
- `ActionExecutor` is the public execution seam. The recording executor is deliberately replaceable and has no forge or host authority.
- The CLI reads JSON and prints read-only JSON projections; it does not mutate configuration.

## Durability rules

Receipt insertion, canonical-event insertion, and action-plan insertion occur in one SQLite transaction. A receipt identifier is idempotent, while distinct receipts for the same green revision remain visible. The canonical event and action plan have stable identities, so repeated observations cannot create duplicate work.

A worker claims one action at a time. Claims have leases and attempts. On startup or before a new claim, expired running leases return to the queue. Executor completion checks the lease owner before recording an outcome. Failed attempts are bounded by the configured retry policy.

## Phase boundary

This ticket supports only the `synthetic` source observation mode and `record` action kind. GitHub, Forgejo, relay, host reconciliation, agent execution, and dashboard serving remain later delivery phases.
