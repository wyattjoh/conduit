# Conduit

Conduit turns trusted source observations into durable, declaratively routed actions. It is a portable Bun and TypeScript application; SQLite is the bootstrap runtime store.

## Bootstrap slice

Ticket 01 supports:

- versioned JSON configuration with source, route, action, and named-secret references;
- synthetic receipts for exact revisions;
- canonical green-event and action-plan deduplication;
- transactional SQLite persistence;
- one-at-a-time leased execution with heartbeated action leases, single-process database ownership, and expired-lease recovery;
- a replaceable `ActionExecutor` boundary and in-memory recording adapter; and
- read-only operator inspection through the CLI.

Ticket 02 additionally supports read-only GitHub branch polling through an injected provider. A poll persists its source cursor and receipt transactionally, evaluates required checks for the exact branch SHA, and routes only green revisions. GitHub polling defaults to five minutes and uses the provider's conditional cursor when available.

Ticket 03 and ticket 04 add provider-neutral workflow-dispatch actions for GitHub and Forgejo. A dispatch action stores only its target forge, repository, workflow, ref, bounded string inputs, and named credential reference. The selected forge provider receives the matching resolved credential only during execution. Dispatch responses retain bounded run identities and classify known-unsent versus uncertain effects; uncertain attempts are reconciled through provider reads before retrying.

No GitHub or Forgejo network client or credential is bundled in the portable core. Relay consumption, host reconciliation, agent execution, and dashboard serving are later phases.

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

The parser rejects duplicate identifiers, unresolved source/action/secret references, unsupported action kinds, malformed values, and secret values. A GitHub source uses `provider: "github"`, `observationModes: ["poll"]`, and may set `pollIntervalMs`; the default is `300000`. A workflow action uses `kind: "workflow-dispatch"`, `provider: "github"` or `"forgejo"`, `repository`, `workflow`, `ref`, bounded string `inputs`, and a required `secretRef`. Input values may use `${event.sha}`, `${event.repository}`, `${event.ref}`, and related event placeholders. The JSON Schema supplies structural/code-point checks only; `parseConfig` is authoritative for UTF-8 byte limits on workflow fields, input keys and values, and aggregate serialized inputs, so schema-valid Unicode can still fail runtime validation. The normalized configuration contains explicit `undefined` values for omitted optional fields.

## Injected forge providers

`GitHubSourceProvider` is the read-only source seam. Its `poll` method receives the configured repository/ref and the last durable conditional cursor, then returns a normalized branch SHA, required-check policy, and check runs. `WorkflowProvider` is the provider-neutral mutation seam for workflow discovery, dispatch, and uncertain-dispatch reconciliation; `GitHubWorkflowProvider` and `ForgejoWorkflowProvider` are compatibility names for the same contract. Tests and deployments provide these adapters; Conduit does not access forge credentials itself. A successful check run for another SHA cannot make the watched revision green.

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

Poll a configured GitHub source immediately, or poll all due GitHub sources:

```sh
conduit poll --config examples/github-poll.config.json --source devenv-agents-main --provider-module ./github-provider.ts
conduit poll --config examples/github-poll.config.json --provider-module ./github-provider.ts --watch
```

`poll` accepts a `GitHubSourceProvider` through the `runCli` embedding seam. The executable can load one from a module exporting `githubProvider` (or a default export); it fails closed when no provider is injected rather than reading credentials implicitly. The no-source form invokes the interval-aware `pollDueSources` scheduler seam, and `--watch` starts its recurring timer. Watch shutdown stops future callbacks and awaits in-flight polls before closing the ledger.

Run queued work later or inspect the complete effective configuration and ledger state:

```sh
bun run src/cli.ts run --config examples/bootstrap.config.json --database .conduit.sqlite
# For workflow actions, inject the provider and execution-time secret resolver modules.
bun run src/cli.ts run --config examples/github-workflow.config.json --database .conduit.sqlite \
  --workflow-provider-module ./github-workflow-provider.ts \
  --secret-resolver-module ./secret-resolver.ts
# Forgejo actions use independently scoped modules.
bun run src/cli.ts run --config examples/forgejo-workflow.config.json --database .conduit.sqlite \
  --forgejo-workflow-provider-module ./forgejo-workflow-provider.ts \
  --forgejo-secret-resolver-module ./forgejo-secret-resolver.ts
bun run src/cli.ts inspect --config examples/bootstrap.config.json --database .conduit.sqlite
```

The inspect projection shows secret references by name and never resolves or prints secret values. Action snapshots expose the latest external-effect classification (`not-sent`, `sent`, or `unknown`) without retaining credentials. Read-only inspection does not claim the writer-process lease. Source cursor snapshots expose only presence flags for opaque conditional values, never their contents. Receipt `observedAt` values must use the ISO-8601 date-time form `YYYY-MM-DDTHH:mm:ss[.fraction](Z|+/-HH:MM)`; timezone offsets such as `+05:30` are accepted.

## Development

```sh
bun install --frozen-lockfile
bun run ci
```

The CI command runs formatting, linting, strict typechecking, the Bun test suite, and the Bun build. The same commands are declared in `.github/workflows/ci.yml`.
