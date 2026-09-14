# Conduit Domain Context

## Source

A **source** is a configured origin of observations. It identifies the provider, repository, and watched ref that define the scope of what Conduit may learn. GitHub sources may enable the injected `poll` observation mode and default to a five-minute polling interval.

## Observation

An **observation** is a provider-specific statement about a revision. It may arrive through a webhook, a scheduled poll, or a synthetic input. A GitHub poll includes the branch head, the repository's required-check names, and check runs whose SHA is evaluated exactly.

## Receipt

A **receipt** is the durable record of one observation delivery. Receipt identity belongs to the delivery mechanism and remains distinct from the revision identity. Poll receipts and source cursors are committed together with any resulting canonical event and action plans.

## Source cursor

A **source cursor** is the durable provider position and health projection for a polling source. Runtime state carries conditional request values, the last successful branch SHA, the last poll timestamps, and bounded failure evidence without replacing a successful cursor after an error. Operator snapshots expose only presence flags for opaque conditional values.

## Canonical event

A **canonical event** is the normalized identity of a revision and its promotion state. Multiple receipts can describe one canonical event.

## Green revision

A **green revision** is an exact source revision that satisfies the configured promotion state. Only a green revision can create the bootstrap action work.

## Route

A **route** is a declarative rule that selects actions when a receipt matches a source and event predicate.

## Action plan

An **action plan** is the durable intention to execute one configured action for one canonical event. Its identity is stable across repeated observations. A provider-neutral workflow-dispatch plan snapshots its target forge, repository, workflow, ref, and bounded string inputs while retaining only a named secret reference.

## Attempt

An **attempt** is one leased execution of an action plan. The SQLite ledger also grants one writer-process lease, and active action leases are renewed while external work is in flight. Attempts record ownership and expiration separately from the action plan's terminal result. An attempt also records whether its provider-side effect is `not-sent`, `sent`, or `unknown`; an expired or uncertain attempt must be reconciled before another workflow dispatch on either forge.

## Outcome

An **outcome** is the bounded evidence returned by an action executor. It explains whether the action succeeded, failed, or became blocked, and may include a provider run identity without including credentials. Workflow dispatch credentials are resolved only at execution time by the selected forge-scoped resolver.
