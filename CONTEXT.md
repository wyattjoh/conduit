# Conduit Domain Context

## Source

A **source** is a configured origin of observations. It identifies the provider, repository, and watched ref that define the scope of what Conduit may learn.

## Observation

An **observation** is a provider-specific statement about a revision. It may arrive through a webhook, a scheduled poll, or a synthetic input.

## Receipt

A **receipt** is the durable record of one observation delivery. Receipt identity belongs to the delivery mechanism and remains distinct from the revision identity.

## Canonical event

A **canonical event** is the normalized identity of a revision and its promotion state. Multiple receipts can describe one canonical event.

## Green revision

A **green revision** is an exact source revision that satisfies the configured promotion state. Only a green revision can create the bootstrap action work.

## Route

A **route** is a declarative rule that selects actions when a receipt matches a source and event predicate.

## Action plan

An **action plan** is the durable intention to execute one configured action for one canonical event. Its identity is stable across repeated observations.

## Attempt

An **attempt** is one leased execution of an action plan. Attempts record ownership and expiration separately from the action plan's terminal result.

## Outcome

An **outcome** is the bounded evidence returned by an action executor. It explains whether the action succeeded, failed, or became blocked.
