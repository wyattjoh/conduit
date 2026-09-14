# Conduit Domain Context

## Source

A **source** is a configured origin of observations. It identifies the provider, repository, and watched ref that define the scope of what Conduit may learn. GitHub sources may enable the injected `poll` observation mode and the authenticated `webhook` observation mode; polling defaults to a five-minute interval.

## Observation

An **observation** is a provider-specific statement about a revision. It may arrive through the Cloudflare relay webhook mailbox, a scheduled poll, or a synthetic input. The relay retains the GitHub delivery ID and bounded repository/ref/SHA/check envelope data, while a GitHub poll includes the repository's required-check names and check runs whose SHA is evaluated exactly.

## Receipt

A **receipt** is the durable record of one observation delivery. Receipt identity belongs to the delivery mechanism and remains distinct from the revision identity. Cloudflare relay receipts use an ordered mailbox cursor and retain no raw body or sensitive header; Conduit persists them through the same local receipt seam as poll observations, recording whether each receipt arrived through `webhook`, `poll`, or `synthetic`. Poll receipts and source cursors are committed together with any resulting canonical event and action plans.

## Source cursor

A **source cursor** is the durable provider position and health projection for a polling source. Runtime state carries conditional request values, the last successful branch SHA, the last poll timestamps, and bounded failure evidence without replacing a successful cursor after an error. Operator snapshots expose only presence flags for opaque conditional values.

## Canonical event

A **canonical event** is the normalized identity of a revision and its promotion state. Multiple receipts can describe one canonical event.

## Green revision

A **green revision** is an exact source revision that satisfies the configured promotion state. Only a green revision can create the bootstrap action work.

## Route

A **route** is a declarative rule that selects actions when a receipt matches a source and event predicate.

## Action plan

An **action plan** is the durable intention to execute one configured action for one canonical event. Its identity is stable across repeated observations and records the route identifiers that selected it. A provider-neutral workflow-dispatch plan snapshots its target forge, repository, workflow, ref, and bounded string inputs while retaining only a named secret reference. A host-reconciliation plan snapshots its managed target identity and bounded target configuration needed to reproduce the approved checkout operation; execution validates that persisted snapshot rather than replacing it with a newer target definition.

## Managed target

A **managed target** is one declaratively registered host checkout and its canonical repository identity. A host-reconciliation action may select exactly one target. The reconciler confirms the target's remote default branch and required checks for the approved SHA, refuses tracked or untracked dirt, divergence, detached or non-default branches, and in-progress Git operations, then permits only a ref-scoped fetch and fast-forward. It warms the checkout through the named public project operation, optionally restarts its declared Herdr session only after clean post-warm verification, and treats any resulting revision or repository diff as a blocked outcome.

## Attempt

An **attempt** is one leased execution of an action plan. The SQLite ledger also grants one writer-process lease, and active action leases are renewed while external work is in flight. Attempts record ownership and expiration separately from the action plan's terminal result, and their bounded history remains visible after restart. An attempt also records whether its provider-side effect is `not-sent`, `sent`, or `unknown`; an expired or uncertain attempt must be reconciled before another workflow dispatch on either forge. A failed workflow attempt with a known `sent` effect is terminal rather than blindly retried, while host reconciliation may retry a known local checkout mutation to rerun an idempotent warm-up or session restart. Terminal outcomes carry bounded correlation identifiers for the first receipt, canonical event, route set, action, attempt, and provider run when available.

## Outcome

An **outcome** is the bounded evidence returned by an action executor. It explains whether the action succeeded, failed, or became blocked, and may include a provider run identity without including credentials. Workflow dispatch credentials are resolved only at execution time by the selected forge-scoped resolver.

## Dashboard read model

A **dashboard read model** is a bounded, JSON-safe projection of the existing application inspection. It preserves the correlation chain `receiptId → eventKey → routeIds → actionId → planId → attemptId` and external run identifiers while redacting sensitive keys, credential paths, and executor evidence before it reaches the browser. Source cursors expose presence flags rather than opaque conditional values. The projection includes effective sources, routes, actions, derived poll schedules, named secret references, source health, relay lag (or explicit unknown state), queue counts, recent canonical events, route fan-out, attempts, retries, outcomes, managed host targets, and blockers.

A **dashboard state** is one of `empty`, `healthy`, `stale`, `failed`, `partial`, `blocked`, or `unknown`; `loading` is a browser-only state. The dashboard HTTP seam accepts `GET` only for its shell, compiled client, and `/api/dashboard` projection. It has no dispatch, retry, approval, configuration-edit, or webhook route. The listener accepts only `localhost`, IPv4 loopback, Tailscale IPv4 `100.64.0.0/10`, Tailscale IPv6 `fd7a:115c:a1e0::/48`, or `*.ts.net` names; it binds loopback by default and may also sit behind a tailnet-only proxy, while public webhook traffic remains on the separate relay.

A **dashboard lifecycle log record** is a bounded structured JSON record emitted through an injectable sink while an action row is projected. It carries the same `receiptId`, `eventKey`, `routeIds`, `actionId`, `planId`, `attemptId`, and external run identity as the dashboard row, but never carries executor evidence or credentials.

A **relay mailbox** is the Cloudflare Durable Object queue between GitHub webhook delivery and Conduit. The public `src/relay.ts` facade separates shared relay contracts/validation, mailbox storage, signed Worker request handling, and HTTPS client transport. Signed webhook requests are normalized into bounded receipts, partitioned by repository/ref, ordered by a monotonic per-partition cursor, retained for an explicit period, and cumulatively acknowledged only after Conduit has committed the corresponding local receipts. Newly accepted local relay receipts trigger one forced exact-check poll through the existing source queue; replay reads are observational, are ingested idempotently, and never advance acknowledgment; replays do not trigger another poll. Mailbox pages must preserve ordered sequences and may advance only to the last receipt actually returned; an empty page keeps its supplied cursor. `replay=true` reads retained receipts without changing acknowledgment state.

A **NixOS deployment boundary** is packaging glue around the portable application, not another domain implementation. `nix/module.nix` renders typed `services.conduit` source/route/action options into the validated versioned JSON contract, references named encrypted systemd credentials without writing their values, owns `/var/lib/conduit` SQLite state under a dedicated user, schedules the existing CLI poll/run cycle plus an ordered forced poll-now oneshot, and exposes the dashboard only on loopback or an explicit Tailscale address. `FileSecretResolver` reads credentials only from the systemd-provided directory while an action executes. Composed Nix evaluation checks preserve the existing Forgejo runner service and its rootless isolation rather than granting Conduit runner paths, user-manager access, Podman authority, or host credentials.
