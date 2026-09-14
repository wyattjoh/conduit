# Conduit

Conduit is a portable Bun and TypeScript service for turning trusted source observations into durable, routed actions.

## Development

- Use Bun 1.4 or newer.
- Install dependencies with `bun install --frozen-lockfile`.
- Run the complete native gate with `bun run ci`.
- Individual gates are `bun run format:check`, `bun run lint`, `bun run typecheck`, `bun run test`, and `bun run build`.
- Keep tests at public seams with temporary SQLite databases and injected clocks/executors.

## Architecture

- `src/config.ts` owns versioned configuration parsing and cross-reference validation.
- `src/ledger.ts` owns transactional SQLite state and lease recovery.
- `src/routing.ts` owns canonical event identity and deterministic route selection.
- `src/github.ts` owns the injected GitHub polling contract, exact-check evaluation, and bounded source errors.
- `src/workflows.ts` owns the provider-neutral workflow-dispatch contract, response validation, and bounded provider errors.
- `src/relay-contract.ts` owns the bounded relay types, public paths, and mailbox defaults shared by relay seams.
- `src/relay-validation.ts` owns the shared UTF-8 bounds, timestamp, receipt, check, cursor, and mailbox-page validation policy.
- `src/relay-mailbox.ts` owns durable mailbox storage, partitioned sequencing, deduplication, replay, retention, and cumulative acknowledgments.
- `src/relay-webhook.ts` owns GitHub signature verification, bounded normalization, and the authenticated Worker request boundary.
- `src/relay-client.ts` owns the HTTPS authenticated Conduit mailbox transport and response decoding.
- `src/relay.ts` is the stable public relay facade over those cohesive modules.
- `src/cloudflare-worker.ts` binds the relay mailbox to a Cloudflare Durable Object Worker without exposing secrets or request bodies.
- `infra/cloudflare.ts` and `alchemy.run.ts` own the typed, reproducible Alchemy deployment description.
- `src/application.ts` composes the domain modules and unifies relay-triggered and scheduled source polling through one ingestion seam.
- `src/reconciliation.ts` owns exact repository-revision verification, fail-closed checkout inspection, fetch/fast-forward, public project warm-up, and declared-session restart sequencing.
- `src/executors.ts` contains the recording adapter, provider-neutral workflow executor, host-reconciliation registry, default action registry, and forge-specific executor bindings.
- `src/dashboard.ts` owns the bounded read-only dashboard projection and GET-only HTTP server seam.
- `src/dashboard-client.tsx` owns the bundled React read-only operator interface.
- `src/secrets.ts` owns the safe systemd credential-directory secret resolver.
- `src/cli.ts` is the operator-facing executable, including the loopback-default dashboard command with validated Tailscale host binding and credential-directory resolver wiring.
- `nix/package.nix`, `nix/module.nix`, and `nix/tests/module-evaluation.nix` own the reusable Nix package, typed NixOS service boundary, encrypted credential wiring, recovery timer, ordered immediate force-poll cycle, durable state ownership, private dashboard exposure, and composed evaluation seam. Nix renders the portable JSON contract; it does not contain application routing rules.

The current phase supports synthetic observations, injected GitHub polling, authenticated Cloudflare relay mailbox ingestion, immediate webhook-triggered exact-check polling, recording actions, injected GitHub or Forgejo workflow dispatch through one provider-neutral contract, opt-in host reconciliation of one managed checkout, a loopback-default read-only React dashboard/API, and a reusable NixOS package/module. Host reconciliation validates the persisted target snapshot, confirms the exact green remote revision, refuses dirty, divergent, or busy checkouts, permits only ref-scoped fetch and fast-forward Git mutations, uses an explicit trusted SSH executable for SSH remotes while preserving HTTPS support, warms through a configured public project operation, optionally restarts the declared Herdr session only after clean post-warm verification, and blocks on any resulting diff. Dashboard binding accepts only loopback or validated Tailscale addresses/names; credentials are independently resolved only at execution time from systemd credential directories; do not add live network clients or agent authority without an explicit ticket. The dashboard exposes only safe projections and GET routes; it never resolves secrets, accepts browser mutations, or shares the public webhook route. The relay stores only normalized webhook envelopes and never logs or persists signing headers, secrets, or raw bodies. The Nix module is packaging/deployment glue and does not move domain rules out of the portable application.

## TypeScript conventions

- Prefer explicit `| undefined` fields over optional object properties in domain types.
- Every public exported type and function has a full multi-line JSDoc comment.
- Keep configuration values data-only; secret values must never enter configuration, snapshots, or logs.
- Preserve the distinction between receipts, canonical events, action plans, attempts, and outcomes.
