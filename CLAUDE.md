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
- `src/application.ts` composes the domain modules and source polling seam.
- `src/executors.ts` contains the recording adapter, provider-neutral workflow executor, default action registry, and forge-specific executor bindings.
- `src/cli.ts` is the operator-facing executable.

The current phase supports synthetic observations, injected GitHub polling, recording actions, and injected GitHub or Forgejo workflow dispatch through one provider-neutral contract. Credentials are independently resolved only at execution time; do not add live network clients, host reconciliation, or agent authority without an explicit ticket.

## TypeScript conventions

- Prefer explicit `| undefined` fields over optional object properties in domain types.
- Every public exported type and function has a full multi-line JSDoc comment.
- Keep configuration values data-only; secret values must never enter configuration, snapshots, or logs.
- Preserve the distinction between receipts, canonical events, action plans, attempts, and outcomes.
