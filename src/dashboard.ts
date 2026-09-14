import { isIP } from "node:net";
import { DEFAULT_POLL_INTERVAL_MS } from "./config.ts";
import { DASHBOARD_STYLES } from "./dashboard-styles.ts";
import type {
  ActionAttemptSnapshot,
  ActionConfig,
  ActionOutcome,
  ActionSnapshot,
  ApplicationSnapshot,
  Clock,
  ConduitConfig,
  EventSnapshot,
  HostReconciliationActionConfig,
  HostTargetConfig,
  JsonObject,
  JsonValue,
  ObservationMode,
  RecordActionConfig,
  RouteConfig,
  SourceConfig,
  SourceCursorSnapshot,
  SourcePollError,
  WorkflowDispatchActionConfig,
} from "./types.ts";

/**
 * Read-only URL for the dashboard's JSON projection.
 */
export const DASHBOARD_API_PATH = "/api/dashboard";

/**
 * Read-only URL for the compiled dashboard client.
 */
export const DASHBOARD_SCRIPT_PATH = "/dashboard.js";

/**
 * Default loopback address used when the dashboard is started without an explicit host.
 *
 * Binding to loopback by default prevents an accidental public listener. Operators who want the
 * dashboard on a tailnet address must opt in through the service's network configuration.
 */
export const DEFAULT_DASHBOARD_HOST = "127.0.0.1";

/**
 * Default local port used by the dashboard server.
 */
export const DEFAULT_DASHBOARD_PORT = 8_787;

/**
 * Maximum number of historical rows returned by one dashboard projection.
 */
export const MAX_DASHBOARD_HISTORY_LIMIT = 500;

/**
 * Default number of recent historical rows returned by the dashboard projection.
 */
export const DEFAULT_DASHBOARD_HISTORY_LIMIT = 100;

const REDACTED = "[REDACTED]";
const CREDENTIAL_PATH_PATTERN =
  /(?:^|[/\\])(?:[^/\\\s"'`]+[/\\])+[^/\\\s"'`]*(?:secret|token|credential|password|api[_-]?key)[^/\\\s"'`]*/gi;
const CREDENTIAL_DIRECTORY_PATH_PATTERN =
  /(?:^|[/\\])(?:run|etc|var|private|home|Users)[/\\](?:[^/\\\s"'`]+[/\\])*(?:secrets?|credentials?|agenix)[/\\][^/\\\s"'`]*/gi;
const SENSITIVE_KEY_PATTERN =
  /(?:secret|token|credential|password|authorization|signature|private.?key|api.?key|access.?key)/i;
const INLINE_SENSITIVE_VALUE_PATTERN =
  /\b(?:secret|token|credential|password|authorization|signature|api[_-]?key|access[_-]?key)\s*[:=]\s*[^\s,;]+/gi;

/**
 * Lifecycle states rendered by the dashboard read model and client.
 */
export type DashboardState =
  | "empty"
  | "healthy"
  | "stale"
  | "failed"
  | "partial"
  | "blocked"
  | "unknown"
  | "loading";

/**
 * Runtime relay status supplied by a relay consumer, without any relay credential material.
 */
export interface DashboardRelayStatus {
  /** Current relay health reported by the consumer. */
  readonly state: "healthy" | "stale" | "failed" | "unknown";
  /** Number of receipts waiting in the relay mailbox, when known. */
  readonly pending: number | undefined;
  /** Age of the oldest pending receipt in milliseconds, when known. */
  readonly lagMs: number | undefined;
  /** Timestamp of the most recently received relay receipt, when known. */
  readonly lastReceivedAt: string | undefined;
  /** Timestamp of the most recent acknowledged relay cursor, when known. */
  readonly lastAcknowledgedAt: string | undefined;
  /** Bounded relay error evidence, when the relay is unhealthy. */
  readonly error: string | undefined;
}

/**
 * Options used to build a deterministic dashboard projection.
 */
export interface DashboardReadModelOptions {
  /** Clock used for generated timestamps, stale checks, and retry timing. */
  readonly now: Clock | undefined;
  /** Relay status supplied by the running relay consumer, if available. */
  readonly relay: DashboardRelayStatus | undefined;
  /** Structured lifecycle logger, or undefined when logging is disabled. */
  readonly logger: DashboardLifecycleLogger | undefined;
  /** Maximum number of recent receipts, events, and actions to return. */
  readonly historyLimit: number | undefined;
}

/**
 * Options used by the HTTP dashboard request handler.
 */
export interface DashboardHandlerOptions extends DashboardReadModelOptions {
  /** Compiled browser client source, or undefined to use the safe fallback client. */
  readonly dashboardScript: string | undefined;
}

/**
 * Safe structured lifecycle record emitted while projecting an action row.
 */
export interface DashboardLifecycleLogRecord {
  /** Stable structured-log event type. */
  readonly type: "conduit.dashboard.lifecycle";
  /** Timestamp at which the dashboard projected the lifecycle row. */
  readonly occurredAt: string;
  /** Action-plan status represented by this record. */
  readonly status: string;
  /** Correlation identifiers shared with the dashboard row. */
  readonly correlation: DashboardCorrelation;
  /** External workflow or agent run identifier, or null. */
  readonly externalRunId: string | null;
}

/**
 * Injectable sink for safe structured dashboard lifecycle records.
 */
export interface DashboardLifecycleLogger {
  /**
   * Receive one bounded lifecycle record without secrets or executor evidence.
   *
   * @param record Safe structured record carrying the dashboard correlation chain.
   */
  log(record: DashboardLifecycleLogRecord): void;
}

/**
 * A narrow application seam required by the dashboard read model.
 */
export interface DashboardApplication {
  /**
   * Return the existing redacted ledger inspection projection.
   *
   * @returns The durable application snapshot without dashboard mutation authority.
   */
  inspect(): ApplicationSnapshot;
}

/**
 * Named secret reference safe for dashboard display.
 */
export interface DashboardSecretReference {
  /** Stable configured name; no resolved value is present. */
  readonly name: string;
}

/**
 * Effective source configuration projected for operators.
 */
export interface DashboardSourceConfig {
  /** Stable source identifier. */
  readonly id: string;
  /** Source provider. */
  readonly provider: SourceConfig["provider"];
  /** Provider repository. */
  readonly repository: string;
  /** Watched source ref. */
  readonly ref: string;
  /** Enabled observation mechanisms. */
  readonly observationModes: readonly ObservationMode[];
  /** Poll interval, or null for non-polling sources. */
  readonly pollIntervalMs: number | null;
  /** Named credential reference, or null. */
  readonly secretRef: string | null;
}

/**
 * Effective route predicate projected with explicit nulls for unconstrained fields.
 */
export interface DashboardEventPredicate {
  /** Required event state, or null. */
  readonly state: string | null;
  /** Required provider, or null. */
  readonly provider: string | null;
  /** Required repository, or null. */
  readonly repository: string | null;
  /** Required ref, or null. */
  readonly ref: string | null;
  /** Required SHA, or null. */
  readonly sha: string | null;
}

/**
 * Effective route configuration projected for operators.
 */
export interface DashboardRouteConfig {
  /** Stable route identifier. */
  readonly id: string;
  /** Source selected by this route. */
  readonly sourceId: string;
  /** Event predicate selected by this route. */
  readonly predicate: DashboardEventPredicate;
  /** Actions selected by this route. */
  readonly actionIds: readonly string[];
}

/**
 * Effective recording action configuration projected for operators.
 */
export interface DashboardRecordActionConfig {
  /** Stable action identifier. */
  readonly id: string;
  /** Action kind. */
  readonly kind: "record";
  /** Human-readable action label. */
  readonly label: string;
  /** Named credential reference, or null. */
  readonly secretRef: string | null;
  /** Maximum retained outcome size. */
  readonly maxOutcomeBytes: number;
}

/**
 * Effective workflow action configuration projected for operators.
 */
export interface DashboardWorkflowActionConfig {
  /** Stable action identifier. */
  readonly id: string;
  /** Action kind. */
  readonly kind: "workflow-dispatch";
  /** Human-readable action label. */
  readonly label: string;
  /** Target forge provider. */
  readonly provider: WorkflowDispatchActionConfig["provider"];
  /** Target repository. */
  readonly repository: string;
  /** Target workflow identifier. */
  readonly workflow: string;
  /** Dispatch ref. */
  readonly ref: string;
  /** Bounded dispatch inputs with sensitive values redacted by key. */
  readonly inputs: Readonly<Record<string, string>>;
  /** Named credential reference. */
  readonly secretRef: string;
  /** Maximum retained outcome size. */
  readonly maxOutcomeBytes: number;
}

/**
 * Effective host-reconciliation action configuration projected for operators.
 */
export interface DashboardHostReconciliationActionConfig {
  /** Stable action identifier. */
  readonly id: string;
  /** Action kind. */
  readonly kind: "host-reconciliation";
  /** Human-readable action label. */
  readonly label: string;
  /** Managed host target selected by the action. */
  readonly targetId: string;
  /** Named credential reference used by the target, or null. */
  readonly secretRef: string | null;
  /** Maximum retained outcome size. */
  readonly maxOutcomeBytes: number;
}

/**
 * Effective managed host target projected for operators.
 */
export interface DashboardHostTargetConfig {
  /** Stable target identifier. */
  readonly id: string;
  /** Forge provider owning the repository. */
  readonly provider: HostTargetConfig["provider"];
  /** Canonical repository identity. */
  readonly repository: string;
  /** Absolute checkout path, redacted to its basename for the dashboard. */
  readonly checkoutPath: string;
  /** Default branch name. */
  readonly defaultBranch: string;
  /** Remote name used for fetch. */
  readonly remote: string;
  /** Public warm-up operation name. */
  readonly warmupOperation: string;
  /** Herdr session name, or null. */
  readonly herdrSession: string | null;
  /** Named credential reference, or null. */
  readonly secretRef: string | null;
}

/**
 * Effective action configuration projected for operators.
 */
export type DashboardActionConfig =
  | DashboardRecordActionConfig
  | DashboardWorkflowActionConfig
  | DashboardHostReconciliationActionConfig;

/**
 * A configured polling schedule derived from a source's observation policy.
 */
export interface DashboardScheduleConfig {
  /** Stable schedule identifier derived from the source identifier. */
  readonly id: string;
  /** Source polled by this schedule. */
  readonly sourceId: string;
  /** Observation mechanism represented by this schedule. */
  readonly mode: "poll";
  /** Configured interval in milliseconds. */
  readonly intervalMs: number;
  /** Whether the schedule is enabled by the effective configuration. */
  readonly enabled: true;
}

/**
 * Effective configuration exposed by the dashboard.
 *
 * Agent templates remain empty in the current phase because their authority layer has not been
 * implemented. Keeping the fields explicit prevents the client from confusing missing data with
 * an undisclosed value.
 */
export interface DashboardEffectiveConfig {
  /** Configuration schema version. */
  readonly version: 1;
  /** Normalized configuration revision. */
  readonly revision: string;
  /** Named secret references only. */
  readonly secrets: readonly DashboardSecretReference[];
  /** Configured sources. */
  readonly sources: readonly DashboardSourceConfig[];
  /** Configured routes. */
  readonly routes: readonly DashboardRouteConfig[];
  /** Configured actions. */
  readonly actions: readonly DashboardActionConfig[];
  /** Poll schedules derived from current sources. */
  readonly schedules: readonly DashboardScheduleConfig[];
  /** Managed host targets configured for host reconciliation. */
  readonly targets: readonly DashboardHostTargetConfig[];
  /** Agent templates, not configured in the current phase. */
  readonly templates: readonly JsonObject[];
}

/**
 * Bounded source-poll error safe for dashboard display.
 */
export interface DashboardPollError {
  /** Stable error category. */
  readonly kind: SourcePollError["kind"];
  /** Redacted bounded provider message. */
  readonly message: string;
  /** Whether a later poll may succeed. */
  readonly retryable: boolean;
  /** HTTP status, or null. */
  readonly statusCode: number | null;
  /** Error timestamp. */
  readonly occurredAt: string;
}

/**
 * Redacted source cursor projection for the dashboard wire contract.
 */
export interface DashboardCursorSnapshot {
  /** Configured source identifier. */
  readonly sourceId: string;
  /** Cursor provider. */
  readonly provider: SourceCursorSnapshot["provider"];
  /** Provider repository identity. */
  readonly repository: string;
  /** Watched source ref. */
  readonly ref: string;
  /** Whether an opaque provider cursor exists. */
  readonly hasProviderCursor: boolean;
  /** Whether an opaque entity tag exists. */
  readonly hasEtag: boolean;
  /** Whether an opaque last-modified value exists. */
  readonly hasLastModified: boolean;
  /** Last observed head revision, or null. */
  readonly headSha: string | null;
  /** Last successful poll timestamp, or null. */
  readonly lastSuccessfulPollAt: string | null;
  /** Last poll attempt timestamp. */
  readonly lastPolledAt: string;
  /** Last bounded poll error, or null. */
  readonly lastError: DashboardPollError | null;
}

/**
 * Source health and cursor projection shown by the dashboard.
 */
export interface DashboardSourceSnapshot extends DashboardSourceConfig {
  /** Source-level state used to distinguish empty, stale, and failed data. */
  readonly health: {
    readonly state: "empty" | "healthy" | "stale" | "failed";
    readonly lastObservedAt: string | null;
    readonly lastPolledAt: string | null;
    readonly error: DashboardPollError | null;
  };
  /** Cursor with opaque conditional values represented only as presence flags. */
  readonly cursor: DashboardCursorSnapshot | null;
}

/**
 * Read-only receipt projection safe for the dashboard response.
 */
export interface DashboardReceiptSnapshot {
  /** Durable local receipt identifier. */
  readonly receiptId: string;
  /** Provider delivery identifier, or null. */
  readonly deliveryId: string | null;
  /** Configured source identifier. */
  readonly sourceId: string;
  /** Observation provider. */
  readonly provider: string;
  /** Provider repository. */
  readonly repository: string;
  /** Observed ref. */
  readonly ref: string;
  /** Observed revision. */
  readonly sha: string;
  /** Promotion state. */
  readonly state: string;
  /** Observation mechanism. */
  readonly observationMode: ObservationMode;
  /** Provider observation timestamp. */
  readonly observedAt: string;
  /** Local receipt timestamp. */
  readonly receivedAt: string;
  /** Bounded normalized provider payload with sensitive fields redacted. */
  readonly payload: JsonObject | null;
}

/**
 * Canonical event projection with route fan-out identifiers.
 */
export interface DashboardEventSnapshot {
  /** Canonical event identity. */
  readonly eventKey: string;
  /** Source that first established the event. */
  readonly sourceId: string;
  /** Provider owning the event. */
  readonly provider: string;
  /** Repository containing the event. */
  readonly repository: string;
  /** Watched ref. */
  readonly ref: string;
  /** Exact green revision. */
  readonly sha: string;
  /** Promotion state. */
  readonly state: string;
  /** Receipt that first established the event. */
  readonly firstReceiptId: string;
  /** First observation timestamp. */
  readonly firstObservedAt: string;
  /** Local event creation timestamp. */
  readonly createdAt: string;
  /** Number of retained receipts for this event. */
  readonly receiptCount: number;
  /** Routes that fanned out from this event. */
  readonly routeIds: readonly string[];
  /** Actions planned from this event. */
  readonly actionIds: readonly string[];
}

/**
 * Correlation identifiers shared with structured action outcomes and logs.
 */
export interface DashboardCorrelation {
  /** Receipt that first established the event. */
  readonly receiptId: string | null;
  /** Canonical event identity. */
  readonly eventKey: string;
  /** Routes that selected the action. */
  readonly routeIds: readonly string[];
  /** Configured action identifier. */
  readonly actionId: string;
  /** Durable action-plan identifier. */
  readonly planId: string;
  /** Durable attempt identifier, or null before an attempt exists. */
  readonly attemptId: string | null;
}

/**
 * Bounded action outcome safe for display.
 */
export interface DashboardOutcome {
  /** Terminal action status. */
  readonly status: string;
  /** Redacted human-readable summary. */
  readonly summary: string;
  /** Structured evidence with sensitive fields redacted, or null. */
  readonly evidence: JsonObject | null;
  /** Correlation identifiers, or null for legacy data. */
  readonly correlation: DashboardCorrelation | null;
  /** External run identifier, or null. */
  readonly externalId: string | null;
  /** External-effect classification, or null. */
  readonly externalEffect: string | null;
  /** Completion timestamp. */
  readonly finishedAt: string;
}

/**
 * Read-only action-attempt projection with correlation and terminal evidence.
 */
export interface DashboardAttemptSnapshot {
  /** Durable attempt identifier. */
  readonly attemptId: string;
  /** Durable action-plan identifier. */
  readonly planId: string;
  /** One-based attempt number. */
  readonly attemptNumber: number;
  /** Lease identifier for this attempt. */
  readonly leaseId: string;
  /** Attempt lifecycle status. */
  readonly status: string;
  /** External-effect classification. */
  readonly externalEffect: string;
  /** Start timestamp. */
  readonly startedAt: string;
  /** Finish timestamp, or null while running. */
  readonly finishedAt: string | null;
  /** Bounded terminal outcome, or null while running. */
  readonly outcome: DashboardOutcome | null;
  /** Shared correlation identifiers, including this attempt. */
  readonly correlation: DashboardCorrelation;
}

/**
 * Read-only action-plan projection with retry and blocker evidence.
 */
export interface DashboardActionSnapshot {
  /** Durable action-plan identifier. */
  readonly planId: string;
  /** Canonical event identity. */
  readonly eventKey: string;
  /** Configured action identifier. */
  readonly actionId: string;
  /** Routes that selected the action. */
  readonly routeIds: readonly string[];
  /** Configuration revision used for planning. */
  readonly configRevision: string;
  /** Action-plan lifecycle status. */
  readonly status: string;
  /** Number of attempts, including expired leases. */
  readonly attempts: number;
  /** Attempt history in durable attempt order. */
  readonly attemptHistory: readonly DashboardAttemptSnapshot[];
  /** Next eligible execution timestamp. */
  readonly availableAt: string;
  /** Lease identifier, or null. */
  readonly leaseId: string | null;
  /** Lease expiration, or null. */
  readonly leaseExpiresAt: string | null;
  /** Latest external effect, or null. */
  readonly lastExternalEffect: string | null;
  /** Latest terminal outcome, or null. */
  readonly outcome: DashboardOutcome | null;
  /** Correlation identifiers for this action plan. */
  readonly correlation: DashboardCorrelation;
  /** External workflow/agent run identifier, or null. */
  readonly externalRunId: string | null;
  /** Retry scheduling state. */
  readonly retry: {
    readonly state: "none" | "ready" | "scheduled";
    readonly availableAt: string | null;
  };
  /** Blocker evidence, or null. */
  readonly blocker: {
    readonly reason: string;
    readonly evidence: JsonObject | null;
  } | null;
  /** Creation timestamp. */
  readonly createdAt: string;
  /** Last update timestamp. */
  readonly updatedAt: string;
}

/**
 * Event-to-route/action fan-out projection.
 */
export interface DashboardRouteFanOut {
  /** Canonical event identity. */
  readonly eventKey: string;
  /** First receipt for the canonical event. */
  readonly receiptId: string;
  /** Matching route identifiers. */
  readonly routeIds: readonly string[];
  /** Action identifiers selected by those routes. */
  readonly actionIds: readonly string[];
}

/**
 * Relay health projection shown by the dashboard.
 */
export interface DashboardRelaySnapshot {
  /** Whether any configured source consumes relay observations. */
  readonly configured: boolean;
  /** Relay state; empty means no relay source is configured. */
  readonly state: "empty" | "healthy" | "stale" | "failed" | "unknown";
  /** Pending mailbox count, or null when the relay consumer did not supply it. */
  readonly pending: number | null;
  /** Oldest pending age, or null when unknown. */
  readonly lagMs: number | null;
  /** Most recent received timestamp, or null. */
  readonly lastReceivedAt: string | null;
  /** Most recent acknowledged timestamp, or null. */
  readonly lastAcknowledgedAt: string | null;
  /** Redacted relay error, or null. */
  readonly error: string | null;
}

/**
 * Queue-depth and action-status counts.
 */
export interface DashboardQueueSnapshot {
  /** Queue state derived from action statuses. */
  readonly state: "empty" | "healthy" | "failed" | "partial" | "blocked";
  /** Queued and running plans. */
  readonly depth: number;
  /** Queued plans. */
  readonly queued: number;
  /** Running plans. */
  readonly running: number;
  /** Queued plans waiting for a retry time. */
  readonly retrying: number;
  /** Succeeded plans. */
  readonly succeeded: number;
  /** Terminal failed plans. */
  readonly failed: number;
  /** Blocked plans. */
  readonly blocked: number;
  /** Earliest future retry, or null. */
  readonly nextRetryAt: string | null;
}

/**
 * Complete read-only dashboard response.
 */
export interface DashboardSnapshot {
  /** Dashboard response schema version. */
  readonly schemaVersion: 1;
  /** Generation timestamp. */
  readonly generatedAt: string;
  /** Overall state used by the client banner. */
  readonly state: Exclude<DashboardState, "loading">;
  /** Effective safe configuration. */
  readonly config: DashboardEffectiveConfig;
  /** Source health and cursor projections. */
  readonly sources: readonly DashboardSourceSnapshot[];
  /** Source cursors retained as a convenient correlation-free table. */
  readonly sourceCursors: readonly DashboardCursorSnapshot[];
  /** Relay health and lag. */
  readonly relay: DashboardRelaySnapshot;
  /** Queue depth and status counts. */
  readonly queue: DashboardQueueSnapshot;
  /** Recent durable receipts. */
  readonly receipts: readonly DashboardReceiptSnapshot[];
  /** Recent canonical events. */
  readonly events: readonly DashboardEventSnapshot[];
  /** Event route fan-out. */
  readonly routeFanOut: readonly DashboardRouteFanOut[];
  /** Recent durable action plans. */
  readonly actions: readonly DashboardActionSnapshot[];
  /** Blocked action projections for a focused operator view. */
  readonly blockers: readonly DashboardActionSnapshot[];
}

/**
 * A request handler for the read-only dashboard and JSON projection.
 */
export type DashboardRequestHandler = (
  request: Request,
) => Response | Promise<Response>;

/**
 * Options used to start a local Bun dashboard listener.
 */
export interface DashboardServerOptions extends DashboardHandlerOptions {
  /** Listener hostname; loopback is the safe default. */
  readonly host: string;
  /** Listener TCP port. */
  readonly port: number;
}

/**
 * Handle returned by the dashboard listener.
 */
export interface DashboardServer {
  /** URL selected by the local Bun listener. */
  readonly url: string;
  /**
   * Stop the listener and resolve when it is closed.
   *
   * @returns A promise that resolves after the listener is closed.
   */
  stop(): Promise<void>;
}

/**
 * Create a structured lifecycle logger that writes one JSON object per record.
 *
 * @param writeLine Output sink supplied by the embedding process.
 * @returns An injectable dashboard lifecycle logger.
 */
export function createDashboardLifecycleLogger(
  writeLine: (line: string) => void,
): DashboardLifecycleLogger {
  return {
    log(record) {
      writeLine(JSON.stringify(record));
    },
  };
}

/**
 * Return deterministic dashboard options with no relay runtime state.
 *
 * @returns Default projection options.
 */
export function defaultDashboardReadModelOptions(): DashboardReadModelOptions {
  return {
    now: undefined,
    relay: undefined,
    logger: undefined,
    historyLimit: undefined,
  };
}

/**
 * Return deterministic dashboard handler options with a safe fallback browser client.
 *
 * @returns Default HTTP handler options.
 */
export function defaultDashboardHandlerOptions(): DashboardHandlerOptions {
  return {
    ...defaultDashboardReadModelOptions(),
    dashboardScript: undefined,
  };
}

/**
 * Return safe local listener defaults for the dashboard.
 *
 * @returns Default server options.
 */
export function defaultDashboardServerOptions(): DashboardServerOptions {
  return {
    ...defaultDashboardHandlerOptions(),
    host: DEFAULT_DASHBOARD_HOST,
    port: DEFAULT_DASHBOARD_PORT,
  };
}

/**
 * Project an existing application inspection into the dashboard's bounded read model.
 *
 * @param snapshot Existing durable ledger inspection.
 * @param options Clock, relay status, lifecycle logger, and history bounds.
 * @returns A JSON-safe dashboard projection with explicit empty/unknown states.
 */
export function projectDashboard(
  snapshot: ApplicationSnapshot,
  options: DashboardReadModelOptions = defaultDashboardReadModelOptions(),
): DashboardSnapshot {
  const now = currentDashboardTime(options.now);
  const historyLimit = validatedHistoryLimit(options.historyLimit);
  const config = projectConfiguration(snapshot.config);
  const allReceipts = snapshot.receipts;
  const allEvents = snapshot.events;
  const allActions = snapshot.actions;
  const sourceCursors = allSourceCursors(snapshot.sourceCursors);
  const sources = config.sources.map((source) =>
    projectSource(
      source,
      sourceCursorFor(snapshot, source.id),
      allReceipts,
      now,
    ),
  );
  const eventByKey = new Map(allEvents.map((event) => [event.eventKey, event]));
  const actions = allActions
    .slice(-historyLimit)
    .map((action) => projectAction(action, eventByKey, now));
  const events = allEvents
    .slice(-historyLimit)
    .map((event) => projectEvent(event, allActions));
  const receipts = allReceipts.slice(-historyLimit).map(projectReceipt);
  const queue = projectQueue(allActions, now);
  const relay = projectRelay(config.sources, allReceipts, options.relay);
  const routeFanOut = events.map((event) => ({
    eventKey: event.eventKey,
    receiptId: event.firstReceiptId,
    routeIds: event.routeIds,
    actionIds: event.actionIds,
  }));
  const blockers = actions.filter((action) => action.status === "blocked");
  emitLifecycleLogs(actions, options.logger, now);

  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    state: projectOverallState(
      sources,
      queue,
      allReceipts,
      allEvents,
      allActions,
    ),
    config,
    sources,
    sourceCursors,
    relay,
    queue,
    receipts,
    events,
    routeFanOut,
    actions,
    blockers,
  };
}

/**
 * Create a read-only HTTP handler for the dashboard shell, client, and JSON projection.
 *
 * Only `GET` is accepted. No request path invokes an application mutation method; rejected
 * methods return before the application is inspected.
 *
 * @param application Narrow inspection seam backed by ConduitApplication.
 * @param options Handler and projection options.
 * @returns A request handler suitable for Bun.serve or a local test harness.
 */
export function createDashboardRequestHandler(
  application: DashboardApplication,
  options: DashboardHandlerOptions = defaultDashboardHandlerOptions(),
): DashboardRequestHandler {
  const dashboardScript = options.dashboardScript ?? DEFAULT_DASHBOARD_CLIENT;
  return async (request) => {
    const url = new URL(request.url);
    const knownPath =
      url.pathname === DASHBOARD_API_PATH ||
      url.pathname === "/" ||
      url.pathname === DASHBOARD_SCRIPT_PATH;
    if (!knownPath) {
      return jsonResponse({ error: "not-found" }, 404);
    }
    if (request.method !== "GET") {
      return methodNotAllowed();
    }

    if (url.pathname === DASHBOARD_API_PATH) {
      const historyLimit = parseHistoryLimit(url.searchParams.get("limit"));
      if (historyLimit.error !== undefined) {
        return jsonResponse({ error: historyLimit.error }, 400);
      }
      try {
        const snapshot = application.inspect();
        return jsonResponse(
          projectDashboard(snapshot, {
            now: options.now,
            relay: options.relay,
            logger: options.logger,
            historyLimit: historyLimit.value ?? options.historyLimit,
          }),
        );
      } catch {
        return jsonResponse(
          { error: "dashboard-unavailable", state: "failed" },
          503,
        );
      }
    }

    if (url.pathname === "/") {
      return textResponse(DASHBOARD_HTML, "text/html; charset=utf-8", 200, {
        "content-security-policy":
          "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      });
    }

    if (url.pathname === DASHBOARD_SCRIPT_PATH) {
      return textResponse(
        dashboardScript,
        "application/javascript; charset=utf-8",
        200,
      );
    }

    return jsonResponse({ error: "not-found" }, 404);
  };
}

/**
 * Start a read-only dashboard listener using Bun's injected HTTP server.
 *
 * The default host is loopback. Tailnet exposure is an operator deployment choice and should
 * bind an explicit tailnet address or a tailnet-only reverse proxy; this module never opens a
 * public ingress and never contacts Cloudflare, GitHub, or Forgejo.
 *
 * @param application Narrow inspection seam backed by ConduitApplication.
 * @param options Listener and handler options.
 * @returns A handle for the running listener.
 */
export function serveDashboard(
  application: DashboardApplication,
  options: DashboardServerOptions = defaultDashboardServerOptions(),
): DashboardServer {
  const host = validateServerOptions(options);
  const handler = createDashboardRequestHandler(application, options);
  const server = Bun.serve({
    hostname: host,
    port: options.port,
    fetch: handler,
  });
  return {
    url: server.url.toString(),
    stop: async () => {
      await server.stop();
    },
  };
}

function projectConfiguration(config: ConduitConfig): DashboardEffectiveConfig {
  return {
    version: config.version,
    revision: config.revision,
    secrets: config.secrets.map((secret) => ({
      name: safeString(secret.name),
    })),
    sources: config.sources.map(projectSourceConfig),
    routes: config.routes.map(projectRouteConfig),
    actions: config.actions.map(projectActionConfig),
    schedules: config.sources
      .filter(
        (source) =>
          source.pollIntervalMs !== undefined &&
          source.observationModes.includes("poll"),
      )
      .map((source) => ({
        id: `poll:${safeString(source.id)}`,
        sourceId: safeString(source.id),
        mode: "poll" as const,
        intervalMs: source.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
        enabled: true as const,
      })),
    targets: config.targets.map(projectTargetConfig),
    templates: [],
  };
}

function projectTargetConfig(
  target: HostTargetConfig,
): DashboardHostTargetConfig {
  const pathParts = target.checkoutPath.split(/[\\/]/u);
  const checkoutName = pathParts[pathParts.length - 1] ?? "checkout";
  return {
    id: safeString(target.id),
    provider: target.provider,
    repository: safeString(target.repository),
    checkoutPath: `[redacted]/${safeString(checkoutName)}`,
    defaultBranch: safeString(target.defaultBranch),
    remote: safeString(target.remote),
    warmupOperation: safeString(target.warmupOperation),
    herdrSession:
      target.herdrSession === undefined
        ? null
        : safeString(target.herdrSession),
    secretRef:
      target.secretRef === undefined ? null : safeString(target.secretRef),
  };
}

function projectSourceConfig(source: SourceConfig): DashboardSourceConfig {
  return {
    id: safeString(source.id),
    provider: source.provider,
    repository: safeString(source.repository),
    ref: safeString(source.ref),
    observationModes: [...source.observationModes],
    pollIntervalMs: source.pollIntervalMs ?? null,
    secretRef:
      source.secretRef === undefined ? null : safeString(source.secretRef),
  };
}

function projectRouteConfig(route: RouteConfig): DashboardRouteConfig {
  return {
    id: safeString(route.id),
    sourceId: safeString(route.sourceId),
    predicate: {
      state: route.predicate.state ?? null,
      provider: route.predicate.provider ?? null,
      repository:
        route.predicate.repository === undefined
          ? null
          : safeString(route.predicate.repository),
      ref:
        route.predicate.ref === undefined
          ? null
          : safeString(route.predicate.ref),
      sha:
        route.predicate.sha === undefined
          ? null
          : safeString(route.predicate.sha),
    },
    actionIds: route.actionIds.map(safeString),
  };
}

function projectActionConfig(action: ActionConfig): DashboardActionConfig {
  if (action.kind === "record") {
    const record = action satisfies RecordActionConfig;
    return {
      id: safeString(record.id),
      kind: record.kind,
      label: safeString(record.label),
      secretRef:
        record.secretRef === undefined ? null : safeString(record.secretRef),
      maxOutcomeBytes: record.maxOutcomeBytes,
    };
  }

  if (action.kind === "host-reconciliation") {
    const reconciliation = action satisfies HostReconciliationActionConfig;
    return {
      id: safeString(reconciliation.id),
      kind: reconciliation.kind,
      label: safeString(reconciliation.label),
      targetId: safeString(reconciliation.targetId),
      secretRef: null,
      maxOutcomeBytes: reconciliation.maxOutcomeBytes,
    };
  }

  const workflow = action satisfies WorkflowDispatchActionConfig;
  const inputs: Record<string, string> = {};
  for (const [name, value] of Object.entries(workflow.inputs)) {
    inputs[safeString(name)] = sensitiveKey(name)
      ? REDACTED
      : safeString(value);
  }
  return {
    id: safeString(workflow.id),
    kind: workflow.kind,
    label: safeString(workflow.label),
    provider: workflow.provider,
    repository: safeString(workflow.repository),
    workflow: safeString(workflow.workflow),
    ref: safeString(workflow.ref),
    inputs,
    secretRef: safeString(workflow.secretRef),
    maxOutcomeBytes: workflow.maxOutcomeBytes,
  };
}

function projectSource(
  source: DashboardSourceConfig,
  cursor: SourceCursorSnapshot | undefined,
  receipts: ApplicationSnapshot["receipts"],
  now: Date,
): DashboardSourceSnapshot {
  const sourceReceipts = receipts.filter(
    (receipt) => receipt.sourceId === source.id,
  );
  const latestReceipt = sourceReceipts[sourceReceipts.length - 1];
  const sourceError = cursor?.lastError;
  const lastObservedAt =
    cursor?.lastSuccessfulPollAt ?? latestReceipt?.observedAt ?? null;
  let state: DashboardSourceSnapshot["health"]["state"] = "empty";
  if (sourceError !== undefined) {
    state = "failed";
  } else if (cursor !== undefined && source.pollIntervalMs !== null) {
    state = isStale(cursor.lastPolledAt, source.pollIntervalMs, now)
      ? "stale"
      : "healthy";
  } else if (latestReceipt !== undefined) {
    state = "healthy";
  }

  return {
    ...source,
    health: {
      state,
      lastObservedAt:
        lastObservedAt === null ? null : safeString(lastObservedAt),
      lastPolledAt: cursor?.lastPolledAt ?? null,
      error: sourceError === undefined ? null : projectPollError(sourceError),
    },
    cursor: cursor === undefined ? null : projectCursor(cursor),
  };
}

function projectCursor(cursor: SourceCursorSnapshot): DashboardCursorSnapshot {
  return {
    sourceId: safeString(cursor.sourceId),
    provider: cursor.provider,
    repository: safeString(cursor.repository),
    ref: safeString(cursor.ref),
    hasProviderCursor: cursor.hasProviderCursor,
    hasEtag: cursor.hasEtag,
    hasLastModified: cursor.hasLastModified,
    headSha: cursor.headSha === undefined ? null : safeString(cursor.headSha),
    lastSuccessfulPollAt:
      cursor.lastSuccessfulPollAt === undefined
        ? null
        : safeString(cursor.lastSuccessfulPollAt),
    lastPolledAt: safeString(cursor.lastPolledAt),
    lastError:
      cursor.lastError === undefined
        ? null
        : projectPollError(cursor.lastError),
  };
}

function projectPollError(error: SourcePollError): DashboardPollError {
  return {
    kind: error.kind,
    message: safeString(error.message),
    retryable: error.retryable,
    statusCode: error.statusCode ?? null,
    occurredAt: safeString(error.occurredAt),
  };
}

function projectReceipt(
  receipt: ApplicationSnapshot["receipts"][number],
): DashboardReceiptSnapshot {
  return {
    receiptId: safeString(receipt.receiptId),
    deliveryId:
      receipt.deliveryId === undefined ? null : safeString(receipt.deliveryId),
    sourceId: safeString(receipt.sourceId),
    provider: safeString(receipt.provider),
    repository: safeString(receipt.repository),
    ref: safeString(receipt.ref),
    sha: safeString(receipt.sha),
    state: safeString(receipt.state),
    observationMode: receipt.observationMode,
    observedAt: safeString(receipt.observedAt),
    receivedAt: safeString(receipt.receivedAt),
    payload:
      receipt.payload === undefined ? null : safeJsonObject(receipt.payload),
  };
}

function projectEvent(
  event: EventSnapshot,
  actions: readonly ActionSnapshot[],
): DashboardEventSnapshot {
  const eventActions = actions.filter(
    (action) => action.eventKey === event.eventKey,
  );
  const routeIds = uniqueStrings(
    eventActions.flatMap((action) => action.routeIds.map(safeString)),
  );
  return {
    eventKey: safeString(event.eventKey),
    sourceId: safeString(event.sourceId),
    provider: safeString(event.provider),
    repository: safeString(event.repository),
    ref: safeString(event.ref),
    sha: safeString(event.sha),
    state: safeString(event.state),
    firstReceiptId: safeString(event.firstReceiptId),
    firstObservedAt: safeString(event.firstObservedAt),
    createdAt: safeString(event.createdAt),
    receiptCount: event.receiptCount,
    routeIds,
    actionIds: uniqueStrings(
      eventActions.map((action) => safeString(action.actionId)),
    ),
  };
}

function projectAction(
  action: ActionSnapshot,
  events: ReadonlyMap<string, EventSnapshot>,
  now: Date,
): DashboardActionSnapshot {
  const event = events.get(action.eventKey);
  const latestAttempt = action.attemptHistory[action.attemptHistory.length - 1];
  const correlation = projectCorrelation(
    action,
    latestAttempt,
    event?.firstReceiptId,
  );
  const attemptHistory = action.attemptHistory.map((attempt) =>
    projectAttempt(action, attempt, event?.firstReceiptId),
  );
  const outcome =
    action.outcome === undefined
      ? null
      : projectOutcome(action.outcome, correlation);
  const externalRunId =
    outcome?.externalId ??
    attemptHistory[attemptHistory.length - 1]?.outcome?.externalId ??
    null;
  const availableAt = safeString(action.availableAt);
  const retry = projectRetry(action.status, availableAt, now);
  const blocker = projectBlocker(action, outcome);

  return {
    planId: safeString(action.planId),
    eventKey: safeString(action.eventKey),
    actionId: safeString(action.actionId),
    routeIds: action.routeIds.map(safeString),
    configRevision: safeString(action.configRevision),
    status: safeString(action.status),
    attempts: action.attempts,
    attemptHistory,
    availableAt,
    leaseId: action.leaseId === undefined ? null : safeString(action.leaseId),
    leaseExpiresAt:
      action.leaseExpiresAt === undefined
        ? null
        : safeString(action.leaseExpiresAt),
    lastExternalEffect:
      action.lastExternalEffect === undefined
        ? null
        : safeString(action.lastExternalEffect),
    outcome,
    correlation,
    externalRunId,
    retry,
    blocker,
    createdAt: safeString(action.createdAt),
    updatedAt: safeString(action.updatedAt),
  };
}

function emitLifecycleLogs(
  actions: readonly DashboardActionSnapshot[],
  logger: DashboardLifecycleLogger | undefined,
  now: Date,
): void {
  if (logger === undefined) {
    return;
  }
  const occurredAt = now.toISOString();
  for (const action of actions) {
    try {
      logger.log({
        type: "conduit.dashboard.lifecycle",
        occurredAt,
        status: action.status,
        correlation: action.correlation,
        externalRunId: action.externalRunId,
      });
    } catch {
      // A logging sink must not turn a read-only inspection into an API failure.
    }
  }
}

function projectAttempt(
  action: ActionSnapshot,
  attempt: ActionAttemptSnapshot,
  receiptId: string | undefined,
): DashboardAttemptSnapshot {
  const correlation = projectCorrelation(action, attempt, receiptId);
  return {
    attemptId: safeString(attempt.attemptId),
    planId: safeString(attempt.planId),
    attemptNumber: attempt.attemptNumber,
    leaseId: safeString(attempt.leaseId),
    status: safeString(attempt.status),
    externalEffect: safeString(attempt.externalEffect),
    startedAt: safeString(attempt.startedAt),
    finishedAt:
      attempt.finishedAt === undefined ? null : safeString(attempt.finishedAt),
    outcome:
      attempt.outcome === undefined
        ? null
        : projectOutcome(attempt.outcome, correlation),
    correlation,
  };
}

function projectCorrelation(
  action: ActionSnapshot,
  attempt: ActionAttemptSnapshot | undefined,
  receiptId: string | undefined,
): DashboardCorrelation {
  const outcomeCorrelation =
    attempt?.outcome?.correlation ?? action.outcome?.correlation;
  return {
    receiptId: outcomeCorrelation?.receiptId ?? receiptId ?? null,
    eventKey: safeString(outcomeCorrelation?.eventKey ?? action.eventKey),
    routeIds: (outcomeCorrelation?.routeIds ?? action.routeIds).map(safeString),
    actionId: safeString(outcomeCorrelation?.actionId ?? action.actionId),
    planId: safeString(outcomeCorrelation?.planId ?? action.planId),
    attemptId: outcomeCorrelation?.attemptId ?? attempt?.attemptId ?? null,
  };
}

function projectOutcome(
  outcome: ActionOutcome,
  fallbackCorrelation: DashboardCorrelation,
): DashboardOutcome {
  const correlation = outcome.correlation;
  return {
    status: safeString(outcome.status),
    summary: safeString(outcome.summary),
    evidence:
      outcome.evidence === undefined ? null : safeJsonObject(outcome.evidence),
    correlation:
      correlation === undefined
        ? fallbackCorrelation
        : {
            receiptId: safeString(correlation.receiptId),
            eventKey: safeString(correlation.eventKey),
            routeIds: correlation.routeIds.map(safeString),
            actionId: safeString(correlation.actionId),
            planId: safeString(correlation.planId),
            attemptId: safeString(correlation.attemptId),
          },
    externalId:
      outcome.externalId === undefined ? null : safeString(outcome.externalId),
    externalEffect:
      outcome.externalEffect === undefined
        ? null
        : safeString(outcome.externalEffect),
    finishedAt: safeString(outcome.finishedAt),
  };
}

function projectRetry(
  status: string,
  availableAt: string,
  now: Date,
): DashboardActionSnapshot["retry"] {
  if (status !== "queued") {
    return { state: "none", availableAt: null };
  }
  const availableTime = Date.parse(availableAt);
  if (Number.isNaN(availableTime) || availableTime <= now.getTime()) {
    return { state: "ready", availableAt };
  }
  return { state: "scheduled", availableAt };
}

function projectBlocker(
  action: ActionSnapshot,
  outcome: DashboardOutcome | null,
): DashboardActionSnapshot["blocker"] {
  if (action.status !== "blocked") {
    return null;
  }
  const evidence = outcome?.evidence ?? null;
  const reason =
    typeof evidence?.reason === "string"
      ? evidence.reason
      : (outcome?.summary ?? "Action is blocked");
  return {
    reason: safeString(reason),
    evidence,
  };
}

function projectQueue(
  actions: readonly ActionSnapshot[],
  now: Date,
): DashboardQueueSnapshot {
  let queued = 0;
  let running = 0;
  let retrying = 0;
  let succeeded = 0;
  let failed = 0;
  let blocked = 0;
  const retryTimes: string[] = [];
  for (const action of actions) {
    if (action.status === "queued") {
      queued += 1;
      const availableAt = Date.parse(action.availableAt);
      if (!Number.isNaN(availableAt) && availableAt > now.getTime()) {
        retrying += 1;
        retryTimes.push(action.availableAt);
      }
    } else if (action.status === "running") {
      running += 1;
    } else if (action.status === "succeeded") {
      succeeded += 1;
    } else if (action.status === "failed") {
      failed += 1;
    } else if (action.status === "blocked") {
      blocked += 1;
    }
  }

  let state: DashboardQueueSnapshot["state"] = "empty";
  if (actions.length > 0) {
    if (blocked > 0 && blocked === actions.length) {
      state = "blocked";
    } else if (failed > 0 && succeeded === 0 && blocked === 0) {
      state = "failed";
    } else if (failed > 0 || blocked > 0 || retrying > 0) {
      state = "partial";
    } else {
      state = "healthy";
    }
  }
  retryTimes.sort();
  return {
    state,
    depth: queued + running,
    queued,
    running,
    retrying,
    succeeded,
    failed,
    blocked,
    nextRetryAt: retryTimes[0] === undefined ? null : safeString(retryTimes[0]),
  };
}

function projectRelay(
  sources: readonly DashboardSourceConfig[],
  receipts: ApplicationSnapshot["receipts"],
  status: DashboardRelayStatus | undefined,
): DashboardRelaySnapshot {
  const configured = sources.some((source) =>
    source.observationModes.includes("webhook"),
  );
  const latestReceipt = receipts
    .filter((receipt) => receipt.observationMode === "webhook")
    .at(-1);
  if (!configured) {
    return {
      configured: false,
      state: "empty",
      pending: null,
      lagMs: null,
      lastReceivedAt: null,
      lastAcknowledgedAt: null,
      error: null,
    };
  }
  if (status === undefined) {
    return {
      configured: true,
      state: "unknown",
      pending: null,
      lagMs: null,
      lastReceivedAt: latestReceipt?.receivedAt ?? null,
      lastAcknowledgedAt: null,
      error: null,
    };
  }
  return {
    configured: true,
    state: status.state,
    pending: safeNonNegativeInteger(status.pending),
    lagMs: safeNonNegativeInteger(status.lagMs),
    lastReceivedAt:
      status.lastReceivedAt === undefined
        ? (latestReceipt?.receivedAt ?? null)
        : safeString(status.lastReceivedAt),
    lastAcknowledgedAt:
      status.lastAcknowledgedAt === undefined
        ? null
        : safeString(status.lastAcknowledgedAt),
    error: status.error === undefined ? null : safeString(status.error),
  };
}

function projectOverallState(
  sources: readonly DashboardSourceSnapshot[],
  queue: DashboardQueueSnapshot,
  receipts: readonly unknown[],
  events: readonly unknown[],
  actions: readonly unknown[],
): Exclude<DashboardState, "loading"> {
  if (
    receipts.length === 0 &&
    events.length === 0 &&
    actions.length === 0 &&
    sources.every((source) => source.health.state === "empty")
  ) {
    return "empty";
  }
  if (queue.blocked > 0) {
    return "blocked";
  }
  const failedSources = sources.filter(
    (source) => source.health.state === "failed",
  );
  if (failedSources.length > 0 && failedSources.length === sources.length) {
    return "failed";
  }
  if (sources.some((source) => source.health.state === "stale")) {
    return "stale";
  }
  if (
    failedSources.length > 0 ||
    queue.state === "failed" ||
    queue.state === "partial"
  ) {
    return "partial";
  }
  return "healthy";
}

function sourceCursorFor(
  snapshot: ApplicationSnapshot,
  sourceId: string,
): SourceCursorSnapshot | undefined {
  return snapshot.sourceCursors.find((cursor) => cursor.sourceId === sourceId);
}

function allSourceCursors(
  cursors: readonly SourceCursorSnapshot[],
): readonly DashboardCursorSnapshot[] {
  return cursors.map(projectCursor);
}

function currentDashboardTime(now: Clock | undefined): Date {
  const current = now?.() ?? new Date();
  if (!(current instanceof Date) || Number.isNaN(current.getTime())) {
    throw new RangeError("dashboard now must return a valid Date");
  }
  return current;
}

function validatedHistoryLimit(value: number | undefined): number {
  const limit = value ?? DEFAULT_DASHBOARD_HISTORY_LIMIT;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_DASHBOARD_HISTORY_LIMIT
  ) {
    throw new RangeError(
      `historyLimit must be an integer from 1 through ${MAX_DASHBOARD_HISTORY_LIMIT}`,
    );
  }
  return limit;
}

function parseHistoryLimit(value: string | null): {
  readonly value: number | undefined;
  readonly error: string | undefined;
} {
  if (value === null) {
    return { value: undefined, error: undefined };
  }
  if (!/^\d+$/.test(value)) {
    return { value: undefined, error: "invalid-limit" };
  }
  const limit = Number(value);
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_DASHBOARD_HISTORY_LIMIT
  ) {
    return { value: undefined, error: "invalid-limit" };
  }
  return { value: limit, error: undefined };
}

function isStale(lastPolledAt: string, intervalMs: number, now: Date): boolean {
  const lastPolled = Date.parse(lastPolledAt);
  return Number.isNaN(lastPolled) || now.getTime() - lastPolled >= intervalMs;
}

function safeNonNegativeInteger(value: number | undefined): number | null {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function safeJsonObject(value: JsonObject): JsonObject {
  const projected = safeJsonValue(value, undefined);
  return isJsonObject(projected) ? projected : {};
}

function safeJsonValue(value: unknown, key: string | undefined): JsonValue {
  if (key !== undefined && sensitiveKey(key)) {
    return REDACTED;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === "string") {
    return safeString(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => safeJsonValue(entry, undefined));
  }
  if (typeof value === "object") {
    const result: Record<string, JsonValue> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      result[safeString(childKey)] = safeJsonValue(childValue, childKey);
    }
    return result;
  }
  return REDACTED;
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return (
    normalized === "path" ||
    normalized.endsWith("path") ||
    normalized === "value" ||
    SENSITIVE_KEY_PATTERN.test(key)
  );
}

function safeString(value: string): string {
  return value
    .replace(CREDENTIAL_PATH_PATTERN, REDACTED)
    .replace(CREDENTIAL_DIRECTORY_PATH_PATTERN, REDACTED)
    .replace(INLINE_SENSITIVE_VALUE_PATTERN, REDACTED);
}

/**
 * Validate a dashboard bind host against the supported loopback and Tailscale forms.
 *
 * Accepted values are `localhost`, IPv4 loopback, the Tailscale IPv4 CGNAT range
 * `100.64.0.0/10`, Tailscale IPv6 `fd7a:115c:a1e0::/48`, and names below `ts.net`. Arbitrary
 * public/private addresses, DNS names, and wildcard binds are rejected before `Bun.serve`.
 *
 * @param host Requested listener hostname.
 * @returns The trimmed host accepted for binding.
 * @throws RangeError when the host is not an explicit loopback or Tailscale address.
 */
export function validateDashboardHost(host: string): string {
  const normalized = host.trim();
  if (normalized.length === 0) {
    throw new RangeError("dashboard host must be a non-empty string");
  }
  if (normalized.toLowerCase() === "localhost") {
    return normalized;
  }

  const addressKind = isIP(normalized);
  if (
    (addressKind === 4 && isAllowedDashboardIPv4(normalized)) ||
    (addressKind === 6 && isAllowedDashboardIPv6(normalized)) ||
    TAILSCALE_HOSTNAME_PATTERN.test(normalized)
  ) {
    return normalized;
  }
  throw new RangeError(
    "dashboard host must be localhost, loopback, or an explicit Tailscale address",
  );
}

function validateServerOptions(options: DashboardServerOptions): string {
  const host = validateDashboardHost(options.host);
  if (
    !Number.isSafeInteger(options.port) ||
    options.port < 1 ||
    options.port > 65_535
  ) {
    throw new RangeError(
      "dashboard port must be an integer from 1 through 65535",
    );
  }
  validatedHistoryLimit(options.historyLimit);
  return host;
}

function isAllowedDashboardIPv4(host: string): boolean {
  const octets = host.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) {
    return false;
  }
  return (
    octets[0] === 127 ||
    (octets[0] === 100 &&
      octets[1] !== undefined &&
      octets[1] >= 64 &&
      octets[1] <= 127)
  );
}

function isAllowedDashboardIPv6(host: string): boolean {
  const normalized = host.toLowerCase();
  if (normalized.includes("%")) {
    return false;
  }
  if (normalized === "::1") {
    return true;
  }
  if (!normalized.includes("::")) {
    const groups = normalized.split(":");
    return isIPv6Loopback(groups) || hasTailscaleIPv6Prefix(groups);
  }
  const parts = normalized.split("::");
  const left = parts[0] ?? "";
  const right = parts[1];
  if (parts.length > 2) {
    return false;
  }
  const leftGroups = left === "" ? [] : left.split(":");
  const rightGroups =
    right === undefined || right === "" ? [] : right.split(":");
  if (leftGroups.length + rightGroups.length >= 8) {
    return false;
  }
  const groups = [
    ...leftGroups,
    ...Array.from(
      { length: 8 - leftGroups.length - rightGroups.length },
      () => "0",
    ),
    ...rightGroups,
  ];
  return isIPv6Loopback(groups) || hasTailscaleIPv6Prefix(groups);
}

function isIPv6Loopback(groups: readonly string[]): boolean {
  return (
    groups.length === 8 &&
    groups.slice(0, 7).every((group) => Number.parseInt(group, 16) === 0) &&
    Number.parseInt(groups[7] ?? "", 16) === 1
  );
}

function hasTailscaleIPv6Prefix(groups: readonly string[]): boolean {
  return (
    groups.length === 8 &&
    groups
      .slice(0, 3)
      .every((group, index) => group === ["fd7a", "115c", "a1e0"][index])
  );
}

const TAILSCALE_HOSTNAME_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/i;

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
      "x-content-type-options": "nosniff",
    },
  });
}

function textResponse(
  body: string,
  contentType: string,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": contentType,
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "method-not-allowed" }), {
    status: 405,
    headers: {
      allow: "GET",
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
      "x-content-type-options": "nosniff",
    },
  });
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <title>Conduit dashboard</title>
    <style>${DASHBOARD_STYLES}</style>
  </head>
  <body>
    <main id="root" class="dashboard-shell">
      <section class="dashboard-loading" aria-live="polite">Loading Conduit dashboard…</section>
    </main>
    <script type="module" src="${DASHBOARD_SCRIPT_PATH}"></script>
  </body>
</html>
`;

const DEFAULT_DASHBOARD_CLIENT = `
const root = document.getElementById("root");
if (root) {
  fetch("${DASHBOARD_API_PATH}", { headers: { accept: "application/json" } })
    .then((response) => {
      if (!response.ok) throw new Error("dashboard request failed");
      return response.json();
    })
    .then((dashboard) => {
      const title = document.createElement("h1");
      title.textContent = "Conduit dashboard";
      const state = document.createElement("p");
      state.textContent = "State: " + String(dashboard.state || "unknown");
      root.replaceChildren(title, state);
    })
    .catch(() => {
      root.replaceChildren(Object.assign(document.createElement("p"), {
        className: "dashboard-error",
        textContent: "Dashboard data is unavailable.",
      }));
    });
}
`;
