# Conduit

Conduit turns trusted source observations into durable, declaratively routed actions. It is a portable Bun and TypeScript application; SQLite is the bootstrap runtime store.

## Bootstrap slice

Ticket 01 supports:

- versioned JSON configuration with source, route, action, and named-secret references;
- synthetic receipts for exact revisions;
- canonical green-event and action-plan deduplication;
- transactional SQLite persistence;
- one-at-a-time leased execution with expired-lease recovery;
- a replaceable `ActionExecutor` boundary and in-memory recording adapter; and
- read-only operator inspection through the CLI.

Forge adapters, relay consumption, host reconciliation, agent execution, and dashboard serving are later phases.

## Configuration

`schemas/conduit-config.v1.schema.json` describes the input shape. `src/config.ts` performs the runtime validation and resolves a deterministic configuration revision. Secret entries contain names only; values are injected by a later deployment adapter and are never accepted by Conduit.

```json
{
  "version": 1,
  "secrets": [{ "name": "source-token" }],
  "sources": [{
    "id": "upstream",
    "provider": "synthetic",
    "repository": "example/devenv-agents",
    "ref": "refs/heads/main",
    "observationModes": ["synthetic"],
    "secretRef": "source-token"
  }],
  "routes": [{
    "id": "record-green",
    "sourceId": "upstream",
    "predicate": { "state": "green" },
    "actionIds": ["record-revision"]
  }],
  "actions": [{
    "id": "record-revision",
    "kind": "record",
    "label": "recorded upstream revision",
    "secretRef": "source-token"
  }]
}
```

The bootstrap parser rejects duplicate identifiers, unresolved source/action/secret references, unsupported action kinds, malformed values, and secret values. The normalized configuration contains explicit `undefined` values for omitted optional fields.

## Operator CLI

Validate effective configuration:

```sh
bun run src/cli.ts validate --config examples/bootstrap.config.json
```

Persist a synthetic receipt and optionally execute its queued action:

```sh
bun run src/cli.ts ingest \
  --config examples/bootstrap.config.json \
  --database .conduit.sqlite \
  --receipt examples/green-receipt.json \
  --run
```

Run queued work later or inspect the complete effective configuration and ledger state:

```sh
bun run src/cli.ts run --config examples/bootstrap.config.json --database .conduit.sqlite
bun run src/cli.ts inspect --config examples/bootstrap.config.json --database .conduit.sqlite
```

The inspect projection shows secret references by name and never resolves or prints secret values. Receipt `observedAt` values must use the ISO-8601 date-time form `YYYY-MM-DDTHH:mm:ss[.fraction](Z|+/-HH:MM)`; timezone offsets such as `+05:30` are accepted.

## Development

```sh
bun install --frozen-lockfile
bun run ci
```

The CI command runs formatting, linting, strict typechecking, the Bun test suite, and the Bun build. The same commands are declared in `.github/workflows/ci.yml`.
