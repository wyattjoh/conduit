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

Ticket 06 unifies relay and polling delivery. A newly accepted webhook receipt is durably written and acknowledged first, then triggers one forced exact-check poll through the same serialized source, ledger, router, and action seams. Scheduled polling remains the five-minute recovery path. Both observations retain their provider delivery IDs and observation mode, while one canonical green revision still creates at most one action plan per configuration revision. Action snapshots retain route IDs, attempt history, bounded correlation evidence, and external run identities so restart recovery remains inspectable.

No GitHub or Forgejo network client is bundled in the portable core. The Cloudflare relay is an independently deployed Alchemy package; Conduit consumes it through an authenticated mailbox client. Ticket 11 adds opt-in host reconciliation for one managed checkout through injected revision, project-operation, and session-restart seams; agent execution remains a later phase. Ticket 07's read-only dashboard/API remains unchanged and does not add forge clients, host authority, or browser mutations.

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

The parser rejects duplicate identifiers, unresolved source/action/target/secret references, unsupported action kinds, malformed values, and secret values. A GitHub source uses `provider: "github"`, `observationModes: ["poll"]` or `["poll", "webhook"]`, and may set `pollIntervalMs`; the default is `300000`. A workflow action uses `kind: "workflow-dispatch"`, `provider: "github"` or `"forgejo"`, `repository`, `workflow`, `ref`, bounded string `inputs`, and a required `secretRef`. A host-reconciliation action uses `kind: "host-reconciliation"` and references a managed `targets` entry containing the provider repository, absolute checkout path, default branch, warm-up operation, and optional provider credential reference. Input values may use `${event.sha}`, `${event.repository}`, `${event.ref}`, and related event placeholders. The JSON Schema supplies structural/code-point checks only; `parseConfig` is authoritative for UTF-8 byte limits on workflow fields, target values, input keys and values, and aggregate serialized inputs, so schema-valid Unicode can still fail runtime validation. The normalized configuration contains explicit `undefined` values for omitted optional fields.

## Injected forge providers

`GitHubSourceProvider` is the read-only source seam. Its `poll` method receives the configured repository/ref and the last durable conditional cursor, then returns a normalized branch SHA, required-check policy, and check runs. `RepositoryRevisionProvider` is the read-only exact-branch/check seam used by host reconciliation. `WorkflowProvider` is the provider-neutral mutation seam for workflow discovery, dispatch, and uncertain-dispatch reconciliation; `GitHubWorkflowProvider` and `ForgejoWorkflowProvider` are compatibility names for the same contract. Tests and deployments provide these adapters; Conduit does not access forge credentials itself. A successful check run for another SHA cannot make the watched revision green.

## Cloudflare GitHub relay

`src/cloudflare-worker.ts` is an Alchemy-bound Cloudflare Worker with a SQLite-backed Durable Object mailbox. The relay implementation is exposed through the small `src/relay.ts` facade: `src/relay-contract.ts` and `src/relay-validation.ts` define shared bounded policy, `src/relay-mailbox.ts` owns durable queue semantics, `src/relay-webhook.ts` owns signed Worker requests, and `src/relay-client.ts` owns HTTPS mailbox transport. `alchemy.run.ts` and `infra/cloudflare.ts` define the Worker, stable mailbox class, secret bindings, and its explicit workers.dev endpoint without contacting Cloudflare during local tests.

The public relay contract is deliberately narrow:

- `POST /webhooks/github` accepts only `push`, `check_run`, and `check_suite` deliveries after validating `X-Hub-Signature-256` over the raw body. Oversized, malformed, unsupported, and invalidly signed requests are rejected before storage.
- `GET /mailbox` and `POST /mailbox/ack` require `Authorization: Bearer <mailbox-token>`. Reads and acknowledgments select a repository/ref partition (the single-partition case may omit it), use decimal cursors, and do not delete retained receipts. The Conduit mailbox client accepts HTTPS origins only.
- `replay=true` re-reads retained receipts. Retention and mailbox capacity are bounded. Duplicate delivery IDs are idempotent, while conflicting reuse is rejected.
- Only normalized delivery, event, repository, ref, SHA, timestamp, and bounded check fields are retained. Secrets, signatures, other headers, and raw webhook bodies never enter mailbox state or responses.

`ConduitApplication.ingestRelayBatch` validates ordered receipt sequences and cursor invariants, writes each receipt through the existing durable local ledger, and acknowledges only the last receipt after all writes succeed for normal reads. Replay reads are observational: they are ingested idempotently but never acknowledged. Newly accepted receipts trigger one immediate, forced exact-check poll when the injected GitHub source provider is available; that poll uses the same source queue and canonical deduplication as scheduled recovery. Relay receipts remain `not-green` because the relay cannot prove the complete required-check policy. Replayed receipts do not trigger a second poll.

Local tests use `InMemoryRelayStorage` and an injected `RelayTransport`; no Cloudflare, GitHub, or live credentials are needed. A deployment operator supplies `CONDUIT_GITHUB_WEBHOOK_SECRET` and `CONDUIT_MAILBOX_TOKEN` only to the Alchemy deployment environment.

## Tailnet dashboard

`src/dashboard.ts` projects the existing `ConduitApplication.inspect()` result into a bounded read-only JSON model. It includes effective sources, routes, actions, derived polling schedules, named secret references, safe managed-target projections, source health and redacted cursors, relay lag or an explicit unknown state, queue depth, recent canonical events, route fan-out, action attempts, retry timing, external run IDs, terminal evidence, and blockers. Agent templates remain an explicit empty collection until that phase exists.

The browser client is a React single-page application built by `bun run build:dashboard`. The dashboard handler exposes only these `GET` routes:

- `/` — the dashboard shell;
- `/dashboard.js` — the compiled browser client (or a safe read-only fallback); and
- `/api/dashboard` — the JSON projection, with an optional bounded `limit` query parameter.

Unknown paths return `404`; mutation methods return `405` on known dashboard paths and never inspect the application. There are no dashboard dispatch, retry, approval, configuration-edit, or webhook endpoints. The response uses `Cache-Control: no-store`, includes only named secret references, and redacts sensitive payload/evidence keys and credential-directory/path values. The browser keeps only this safe projection in client state. Each projected action can also be sent to an injected structured lifecycle logger; its JSON record carries the same receipt, event, route, action, plan, attempt, and external-run identifiers without evidence or credentials.

The CLI dashboard command is loopback-safe by default and does not acquire the SQLite writer lease:

```sh
bun run src/cli.ts dashboard \
  --config examples/bootstrap.config.json \
  --database .conduit.sqlite \
  --host 127.0.0.1 \
  --port 8787
```

The listener accepts only `localhost`, IPv4 loopback (`127.0.0.0/8`), Tailscale IPv4 (`100.64.0.0/10`), Tailscale IPv6 (`fd7a:115c:a1e0::/48`), or an explicit `*.ts.net` MagicDNS name; wildcard, private, arbitrary public, and other DNS hosts are rejected before binding. The safe default is loopback. For tailnet access, bind the listener to a validated Tailscale address or keep it on loopback behind a tailnet-only proxy. Public GitHub webhook traffic remains on the separate Cloudflare relay surface; the dashboard never contacts Cloudflare, GitHub, Forgejo, or any other live service.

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
# Host reconciliation additionally requires revision-provider, project-operation,
# an explicit trusted absolute SSH executable for SSH remotes, and (when a target
# declares a Herdr session) a session-restarter module. HTTPS remotes do not need SSH.
conduit run --config examples/host-reconciliation.config.json --database .conduit.sqlite \
  --github-revision-provider-module ./github-revision-provider.ts \
  --project-operation-module ./project-operations.ts \
  --session-restarter-module ./session-restarter.ts \
  --ssh-executable /usr/bin/ssh \
  --credentials-directory /run/credentials/conduit
bun run src/cli.ts inspect --config examples/bootstrap.config.json --database .conduit.sqlite
```

The inspect projection shows secret references by name and never resolves or prints secret values. Action snapshots expose route IDs, attempt history, bounded correlation identifiers, external run IDs, and the latest external-effect classification (`not-sent`, `sent`, or `unknown`) without retaining credentials. Read-only inspection does not claim the writer-process lease. Source cursor snapshots expose only presence flags for opaque conditional values, never their contents. Receipt snapshots identify whether an observation arrived through `poll`, `webhook`, or `synthetic`. Receipt `observedAt` values must use the ISO-8601 date-time form `YYYY-MM-DDTHH:mm:ss[.fraction](Z|+/-HH:MM)`; timezone offsets such as `+05:30` are accepted.

## NixOS packaging and operation

The repository exports a reusable Nix package and NixOS module through `flake.nix`. The
module keeps the portable JSON contract authoritative while providing typed options for
`services.conduit.secrets`, `sources`, `targets`, `routes`, and `actions`. Host-reconciliation
services inject separate repository-revision provider and named public project-operation and
session-restarter modules, and supply the immutable OpenSSH executable for SSH remotes; their
managed checkout paths are included in the service's writable paths. The flake
package pins the small React runtime dependency set by integrity hash so the packaged dashboard
is built without a mutable dependency install:

```nix
services.conduit = {
  enable = true;
  secrets.github.encryptedFile = "/etc/credstore.encrypted/conduit-github";
  sources.devenv-agents = {
    provider = "github";
    repository = "wyattjoh/devenv-agents";
    ref = "refs/heads/main";
    observationModes = [ "poll" ];
    secretRef = "github";
  };
  githubProviderModule = ./github-provider.mjs;
  dashboard.enable = true;
  dashboard.host = "127.0.0.1";
};
```

Nix renders only versioned configuration data and named secret references to
`/etc/conduit/config.json`; the portable `conduit validate` preflight remains the
source of truth for application cross-reference and routing validation. Secret values
are loaded at execution time through `LoadCredentialEncrypted` from the host's systemd
credential store. The service owns
`/var/lib/conduit/conduit.sqlite`, validates the generated document before every cycle,
uses Conduit's single-process SQLite lease, and runs a persistent five-minute recovery
timer. `conduit-poll-now` starts a distinct, ordered credentialed oneshot service that
invokes `conduit poll --force-all` for every pollable source, then runs pending actions
through the normal durable executor without changing the timer.

The dashboard is disabled unless explicitly enabled and defaults to loopback. A tailnet
exposure must bind an explicit Tailscale address/name and adds a firewall allowance only
on the declared Tailscale interface; no public listener is created. The module does not
modify Forgejo runner services, runner paths, user managers, Podman sockets, or host
credentials. Evaluate the composed module locally with:

```sh
nix eval --impure --expr 'let nixpkgs = builtins.getFlake "nixpkgs"; pkgs = import nixpkgs.outPath {}; in import ./nix/tests/module-evaluation.nix { inherit pkgs nixpkgs; }'
```

## Development

```sh
bun install --frozen-lockfile
bun run ci
```

The CI command runs formatting, linting, strict typechecking, the Bun test suite, the React dashboard bundle, and the Bun build. The same commands are declared in `.github/workflows/ci.yml`.
