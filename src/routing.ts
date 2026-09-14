import { createHash } from "node:crypto";
import type {
  ActionConfig,
  CanonicalEvent,
  ConduitConfig,
  EventPredicate,
  PlannedAction,
  SourceReceipt,
} from "./types.ts";

/**
 * Build the canonical green-revision identity used for event and action deduplication.
 *
 * @param receipt Normalized provider observation.
 * @returns A stable, component-encoded provider/repository/ref/SHA/state identity.
 */
export function canonicalEventKey(receipt: SourceReceipt): string {
  return [
    receipt.provider,
    receipt.repository,
    receipt.ref,
    receipt.sha,
    receipt.state,
  ]
    .map((component) => encodeURIComponent(component))
    .join("/");
}

/**
 * Select action definitions for a source receipt using deterministic route order.
 *
 * @param config Effective Conduit configuration.
 * @param receipt Normalized source receipt.
 * @returns Unique action definitions in the order their routes first match.
 */
export function routeReceipt(
  config: ConduitConfig,
  receipt: SourceReceipt,
): readonly ActionConfig[] {
  const actionById = new Map(
    config.actions.map((action) => [action.id, action]),
  );
  const selected = new Map<string, ActionConfig>();

  for (const route of config.routes) {
    if (
      route.sourceId !== receipt.sourceId ||
      !matchesPredicate(route.predicate, receipt)
    ) {
      continue;
    }
    for (const actionId of route.actionIds) {
      const action = actionById.get(actionId);
      if (action !== undefined) {
        selected.set(action.id, action);
      }
    }
  }

  return [...selected.values()];
}

/**
 * Create a durable canonical event and deterministic action-plan payloads for a green receipt.
 *
 * @param config Effective Conduit configuration.
 * @param receipt Green source receipt to promote.
 * @param createdAt Timestamp used for event creation and action identity snapshots.
 * @returns The canonical event and routed action plans.
 */
export function planReceipt(
  config: ConduitConfig,
  receipt: SourceReceipt,
  createdAt: Date,
): {
  readonly event: CanonicalEvent;
  readonly plans: readonly PlannedAction[];
} {
  if (receipt.state !== "green") {
    throw new Error("Only green receipts can become canonical events");
  }

  const event: CanonicalEvent = {
    eventKey: canonicalEventKey(receipt),
    sourceId: receipt.sourceId,
    provider: receipt.provider,
    repository: receipt.repository,
    ref: receipt.ref,
    sha: receipt.sha,
    state: receipt.state,
    firstReceiptId: receipt.receiptId,
    firstObservedAt: receipt.observedAt,
    createdAt: createdAt.toISOString(),
  };
  const actions = routeReceipt(config, receipt);
  const plans = actions.map((action) => ({
    planId: actionPlanId(event.eventKey, action.id, config.revision),
    configRevision: config.revision,
    event,
    action,
    input: {
      eventKey: event.eventKey,
      sourceId: event.sourceId,
      provider: event.provider,
      repository: event.repository,
      ref: event.ref,
      sha: event.sha,
      state: event.state,
      actionId: action.id,
      ...(action.kind === "workflow-dispatch"
        ? { workflowInputs: action.inputs }
        : {}),
    },
  }));

  return { event, plans };
}

/**
 * Build a deterministic action-plan identifier for one event and configuration revision.
 *
 * @param eventKey Canonical event identity.
 * @param actionId Action configuration identifier.
 * @param configRevision Configuration revision used to route the event.
 * @returns A stable SHA-256 plan identifier.
 */
export function actionPlanId(
  eventKey: string,
  actionId: string,
  configRevision: string,
): string {
  return createHash("sha256")
    .update(`${eventKey}\u0000${actionId}\u0000${configRevision}`)
    .digest("hex");
}

function matchesPredicate(
  predicate: EventPredicate,
  receipt: SourceReceipt,
): boolean {
  return (
    (predicate.state === undefined || predicate.state === receipt.state) &&
    (predicate.provider === undefined ||
      predicate.provider === receipt.provider) &&
    (predicate.repository === undefined ||
      predicate.repository === receipt.repository) &&
    (predicate.ref === undefined || predicate.ref === receipt.ref) &&
    (predicate.sha === undefined || predicate.sha === receipt.sha)
  );
}
