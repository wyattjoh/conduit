/**
 * A JSON scalar accepted by Conduit's portable configuration and ledger snapshots.
 */
export type JsonPrimitive = string | number | boolean | null;

/**
 * A JSON object with recursively JSON-compatible values.
 */
export type JsonObject = {
  readonly [key: string]: JsonValue;
};

/**
 * A value that can be represented without runtime-specific serialization.
 */
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];

/**
 * Provider identity used by a source receipt and its canonical event.
 */
export type SourceProvider = "synthetic" | "github";

/**
 * Observation mechanisms a source may expose to the runtime.
 */
export type ObservationMode = "synthetic" | "poll";

/**
 * Lifecycle state reported for a GitHub check run.
 */
export type GitHubCheckStatus =
  | "queued"
  | "in_progress"
  | "pending"
  | "completed";

/**
 * Terminal conclusion values reported for a GitHub check run.
 */
export type GitHubCheckConclusion =
  | "success"
  | "failure"
  | "neutral"
  | "cancelled"
  | "skipped"
  | "timed_out"
  | "action_required"
  | "stale"
  | "startup_failure"
  | "unknown";

/**
 * Classification applied to a failed source poll.
 */
export type SourcePollErrorKind =
  | "authentication"
  | "forbidden"
  | "not-found"
  | "rate-limited"
  | "unavailable"
  | "invalid-response"
  | "unknown";

/**
 * Bounded evidence describing why a source poll failed.
 */
export interface SourcePollError {
  /** Stable failure category used for retry and operator reporting. */
  readonly kind: SourcePollErrorKind;
  /** Bounded provider or validation message. */
  readonly message: string;
  /** Whether retrying the same poll may succeed later. */
  readonly retryable: boolean;
  /** HTTP status associated with the failure, when available. */
  readonly statusCode: number | undefined;
  /** Timestamp at which the failure was recorded. */
  readonly occurredAt: string;
}

/**
 * Promotion state used when deciding whether an observation becomes a canonical event.
 */
export type EventState = "green" | "not-green";

/**
 * Action kinds supported by the bootstrap phase.
 */
export type ActionKind = "record";

/**
 * A named secret reference. The value is resolved by deployment configuration, never by
 * the portable Conduit configuration document.
 */
export interface SecretConfig {
  /** Stable name used by sources and actions. */
  readonly name: string;
}

/**
 * Declarative source identity and observation policy.
 */
export interface SourceConfig {
  /** Stable source identifier referenced by routes. */
  readonly id: string;
  /** Forge or synthetic provider that owns the source. */
  readonly provider: SourceProvider;
  /** Provider repository in its canonical owner/name form. */
  readonly repository: string;
  /** Watched branch or ref. */
  readonly ref: string;
  /** Enabled observation mechanisms. */
  readonly observationModes: readonly ObservationMode[];
  /** Poll interval in milliseconds, or undefined for non-polling sources. */
  readonly pollIntervalMs: number | undefined;
  /** Named credential reference, if this adapter requires one. */
  readonly secretRef: string | undefined;
}

/**
 * A normalized check run returned by an injected GitHub source provider.
 */
export interface GitHubCheckRun {
  /** Check name or status context. */
  readonly name: string;
  /** Revision to which this check run belongs. */
  readonly sha: string;
  /** Current lifecycle state of the check run. */
  readonly status: GitHubCheckStatus;
  /** Terminal conclusion, or undefined while the run is active. */
  readonly conclusion: GitHubCheckConclusion | undefined;
}

/**
 * Durable source cursor and health state supplied to a polling provider.
 *
 * Opaque conditional values are runtime state and must not be exposed in operator snapshots.
 */
export interface SourceCursor {
  /** Configured source identifier. */
  readonly sourceId: string;
  /** Provider owning the source. */
  readonly provider: SourceProvider;
  /** Provider repository identity. */
  readonly repository: string;
  /** Watched branch or ref. */
  readonly ref: string;
  /** Provider-specific conditional cursor, when available. */
  readonly providerCursor: string | undefined;
  /** Last branch revision observed successfully. */
  readonly headSha: string | undefined;
  /** Last entity tag used for conditional requests. */
  readonly etag: string | undefined;
  /** Last modification timestamp used for conditional requests. */
  readonly lastModified: string | undefined;
  /** Timestamp of the most recent successful provider observation. */
  readonly lastSuccessfulPollAt: string | undefined;
  /** Timestamp of the most recent poll attempt. */
  readonly lastPolledAt: string;
  /** Most recent bounded provider error, if the last poll failed. */
  readonly lastError: SourcePollError | undefined;
}

/**
 * Redacted source cursor projection safe for operator snapshots and CLI output.
 */
export interface SourceCursorSnapshot {
  /** Configured source identifier. */
  readonly sourceId: string;
  /** Provider owning the source. */
  readonly provider: SourceProvider;
  /** Provider repository identity. */
  readonly repository: string;
  /** Watched branch or ref. */
  readonly ref: string;
  /** Whether a provider-specific conditional cursor is stored. */
  readonly hasProviderCursor: boolean;
  /** Whether an entity tag is stored for conditional requests. */
  readonly hasEtag: boolean;
  /** Whether a last-modified value is stored for conditional requests. */
  readonly hasLastModified: boolean;
  /** Last branch revision observed successfully. */
  readonly headSha: string | undefined;
  /** Timestamp of the most recent successful provider observation. */
  readonly lastSuccessfulPollAt: string | undefined;
  /** Timestamp of the most recent poll attempt. */
  readonly lastPolledAt: string;
  /** Most recent bounded provider error, if the last poll failed. */
  readonly lastError: SourcePollError | undefined;
}

/**
 * Request sent to the injected GitHub source provider for one configured source.
 */
export interface GitHubPollRequest {
  /** Configured GitHub source being observed. */
  readonly source: SourceConfig;
  /** Last durable cursor, or undefined before the first poll. */
  readonly cursor: SourceCursor | undefined;
}

/**
 * Normalized GitHub branch and required-check observation returned by a provider.
 */
export interface GitHubPollResponse {
  /** Whether the provider returned a new relevant branch/check observation. */
  readonly status: "changed" | "not-modified";
  /** Branch head revision when status is changed. */
  readonly sha: string | undefined;
  /** Required check names for the repository policy at the observed revision. */
  readonly requiredChecks: readonly string[];
  /** Check runs used to evaluate the exact revision. */
  readonly checkRuns: readonly GitHubCheckRun[];
  /** Entity tag for the next conditional request, when available. */
  readonly etag: string | undefined;
  /** Last-modified value for the next conditional request, when available. */
  readonly lastModified: string | undefined;
  /** Provider-specific cursor for the next request, when available. */
  readonly providerCursor: string | undefined;
  /** Provider observation timestamp, or undefined when unavailable. */
  readonly observedAt: string | undefined;
  /** Provider observation identifier, when one exists. */
  readonly deliveryId: string | undefined;
}

/**
 * Injected boundary used to observe GitHub branch heads and required checks.
 */
export interface GitHubSourceProvider {
  /**
   * Poll one configured GitHub source using its last successful cursor.
   *
   * @param request Source identity and durable conditional cursor.
   * @returns A changed observation or an explicit not-modified result.
   */
  poll(request: GitHubPollRequest): Promise<GitHubPollResponse>;
}

/**
 * Result of one source poll, including durable ingestion and health evidence.
 */
export interface SourcePollResult {
  /** Configured source identifier. */
  readonly sourceId: string;
  /** Outcome of the provider poll and exact-check evaluation. */
  readonly status: "green" | "not-green" | "not-modified" | "error";
  /** Observed revision when the provider returned one. */
  readonly sha: string | undefined;
  /** Newly persisted poll receipt, when one was created. */
  readonly receiptId: string | undefined;
  /** Receipt/event/action insertion details, when an observation was persisted. */
  readonly ingestion: IngestionResult | undefined;
  /** Redacted durable cursor after this poll attempt. */
  readonly cursor: SourceCursorSnapshot;
  /** Bounded error evidence when status is error. */
  readonly error: SourcePollError | undefined;
}

/**
 * Timer boundary used by the recurring source-poll scheduler.
 */
export interface PollTimer {
  /** Schedule recurring callback execution. */
  setInterval(callback: () => void, intervalMs: number): unknown;
  /** Cancel a previously scheduled callback. */
  clearInterval(handle: unknown): void;
}

/**
 * Handle used to stop a recurring source-poll scheduler.
 */
export interface PollingHandle {
  /** Stop future polling and resolve after in-flight cycles drain; repeated calls return the same promise. */
  stop(): Promise<void>;
}

/**
 * Event fields a route may constrain in addition to its source reference.
 */
export interface EventPredicate {
  /** Required promotion state, or undefined to match either state. */
  readonly state: EventState | undefined;
  /** Required provider, or undefined to use the source provider. */
  readonly provider: SourceProvider | undefined;
  /** Required repository, or undefined to use the source repository. */
  readonly repository: string | undefined;
  /** Required ref, or undefined to use the source ref. */
  readonly ref: string | undefined;
  /** Required commit SHA, or undefined to match every SHA. */
  readonly sha: string | undefined;
}

/**
 * A deterministic route from one source to one or more configured actions.
 */
export interface RouteConfig {
  /** Stable route identifier. */
  readonly id: string;
  /** Source identifier whose observations this route evaluates. */
  readonly sourceId: string;
  /** Predicate applied to normalized observations. */
  readonly predicate: EventPredicate;
  /** Action identifiers planned when the predicate matches. */
  readonly actionIds: readonly string[];
}

/**
 * Configuration for the recording action used by the bootstrap phase.
 */
export interface ActionConfig {
  /** Stable action identifier. */
  readonly id: string;
  /** Action implementation selected by the executor registry. */
  readonly kind: ActionKind;
  /** Human-readable label included in the bounded terminal outcome. */
  readonly label: string;
  /** Named credential reference, if the action needs one. */
  readonly secretRef: string | undefined;
  /** Maximum number of UTF-8 bytes retained for this action's outcome. */
  readonly maxOutcomeBytes: number;
}

/**
 * The normalized, versioned configuration consumed by the application.
 */
export interface ConduitConfig {
  /** Configuration schema version. */
  readonly version: 1;
  /** SHA-256 revision of the normalized configuration. */
  readonly revision: string;
  /** Named secrets available to runtime adapters. */
  readonly secrets: readonly SecretConfig[];
  /** Configured event sources. */
  readonly sources: readonly SourceConfig[];
  /** Deterministic source-to-action routes. */
  readonly routes: readonly RouteConfig[];
  /** Configured action definitions. */
  readonly actions: readonly ActionConfig[];
}

/**
 * A provider observation accepted by the source runtime.
 */
export interface SourceReceipt {
  /** Durable local receipt identifier. */
  readonly receiptId: string;
  /** Original provider delivery identifier, when one exists. */
  readonly deliveryId: string | undefined;
  /** Configured source that produced the receipt. */
  readonly sourceId: string;
  /** Provider that reported the observation. */
  readonly provider: SourceProvider;
  /** Provider repository identity. */
  readonly repository: string;
  /** Observed branch or ref. */
  readonly ref: string;
  /** Observed commit SHA. */
  readonly sha: string;
  /** Provider check state for the exact SHA. */
  readonly state: EventState;
  /** Provider timestamp in `YYYY-MM-DDTHH:mm:ss[.fraction](Z|+/-HH:MM)` ISO-8601 form. */
  readonly observedAt: string;
  /** Bounded provider fields retained for audit and normalization. */
  readonly payload: JsonObject | undefined;
}

/**
 * Canonical identity and metadata for one green revision.
 */
export interface CanonicalEvent {
  /** Deduplication key in provider/repository/ref/SHA/state form. */
  readonly eventKey: string;
  /** Source that first produced this canonical event. */
  readonly sourceId: string;
  /** Provider that owns the revision. */
  readonly provider: SourceProvider;
  /** Provider repository identity. */
  readonly repository: string;
  /** Watched branch or ref. */
  readonly ref: string;
  /** Exact revision SHA. */
  readonly sha: string;
  /** Canonical promotion state. */
  readonly state: EventState;
  /** Receipt that first established the canonical event. */
  readonly firstReceiptId: string;
  /** Timestamp of the first observation. */
  readonly firstObservedAt: string;
  /** Timestamp when the canonical event was persisted. */
  readonly createdAt: string;
}

/**
 * Durable action-plan lifecycle state.
 */
export type ActionPlanStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "blocked";

/**
 * Terminal status returned by an action executor.
 */
export type ActionExecutionStatus = "succeeded" | "failed" | "blocked";

/**
 * A bounded terminal result retained for operator inspection.
 */
export interface ActionOutcome {
  /** Terminal executor status. */
  readonly status: ActionExecutionStatus;
  /** Human-readable result summary. */
  readonly summary: string;
  /** Structured bounded evidence, if supplied by the executor. */
  readonly evidence: JsonObject | undefined;
  /** Provider or action-specific identifier, if one exists. */
  readonly externalId: string | undefined;
  /** Timestamp at which the terminal result was recorded. */
  readonly finishedAt: string;
}

/**
 * A request handed to the public action-executor boundary.
 */
export interface ActionExecutionRequest {
  /** Durable action-plan identifier. */
  readonly planId: string;
  /** Durable attempt identifier for this lease. */
  readonly attemptId: string;
  /** Canonical event being acted upon. */
  readonly event: CanonicalEvent;
  /** Action configuration snapshot selected when the plan was created. */
  readonly action: ActionConfig;
  /** Immutable input snapshot stored with the plan. */
  readonly input: JsonObject;
  /** Current execution timestamp. */
  readonly startedAt: string;
}

/**
 * The result returned by an action implementation.
 */
export interface ActionExecutionResult {
  /** Executor status for this attempt. */
  readonly status: ActionExecutionStatus;
  /** Human-readable bounded summary. */
  readonly summary: string;
  /** Structured evidence to retain, if available. */
  readonly evidence: JsonObject | undefined;
  /** Provider or action-specific identifier, if one exists. */
  readonly externalId: string | undefined;
}

/**
 * Stable public seam used to execute a leased action plan.
 */
export interface ActionExecutor {
  /**
   * Execute one leased action and return a terminal or retryable result.
   *
   * @param request Durable action context and configuration snapshot.
   * @returns The bounded executor result before ledger persistence.
   */
  execute(request: ActionExecutionRequest): Promise<ActionExecutionResult>;
}

/**
 * A captured invocation produced by the recording executor.
 */
export interface RecordingInvocation {
  /** Action-plan identifier received by the executor. */
  readonly planId: string;
  /** Canonical event identity received by the executor. */
  readonly eventKey: string;
  /** Action label used for the recording. */
  readonly label: string;
  /** Timestamp at which the invocation was received. */
  readonly startedAt: string;
}

/**
 * Action plan payload passed to the ledger in the same transaction as its event.
 */
export interface PlannedAction {
  /** Deterministic action-plan identifier. */
  readonly planId: string;
  /** Configuration revision used to create the plan. */
  readonly configRevision: string;
  /** Canonical event represented by the plan. */
  readonly event: CanonicalEvent;
  /** Action configuration snapshot. */
  readonly action: ActionConfig;
  /** Immutable input snapshot for the executor. */
  readonly input: JsonObject;
}

/**
 * An action plan claimed for one execution attempt.
 */
export interface ClaimedAction extends PlannedAction {
  /** Durable attempt identifier. */
  readonly attemptId: string;
  /** Lease identifier proving ownership of the claim. */
  readonly leaseId: string;
  /** Timestamp at which the attempt started. */
  readonly startedAt: string;
}

/**
 * Result returned after a receipt is persisted and routed.
 */
export interface IngestionResult {
  /** Whether this receipt identifier was newly inserted. */
  readonly receiptAccepted: boolean;
  /** Whether this observation created a canonical event. */
  readonly canonicalEventCreated: boolean;
  /** Canonical event key, if the receipt was green. */
  readonly eventKey: string | undefined;
  /** Action plans newly created by this ingestion. */
  readonly plannedActionIds: readonly string[];
}

/**
 * Result returned after claiming or executing one action plan.
 */
export interface ActionRunResult {
  /** Durable action-plan identifier. */
  readonly planId: string;
  /** Durable attempt identifier. */
  readonly attemptId: string;
  /** Result of this call, including retrying non-terminal work. */
  readonly status: "succeeded" | "retrying" | "failed" | "blocked";
  /** Terminal outcome, or undefined while retrying. */
  readonly outcome: ActionOutcome | undefined;
}

/**
 * Read-only receipt projection for the operator CLI and dashboard seam.
 */
export interface ReceiptSnapshot extends SourceReceipt {
  /** Timestamp when Conduit durably received the receipt. */
  readonly receivedAt: string;
}

/**
 * Read-only canonical event projection for operators.
 */
export interface EventSnapshot extends CanonicalEvent {
  /** Number of provider receipts associated with this canonical event. */
  readonly receiptCount: number;
}

/**
 * Read-only action-plan projection for operators.
 */
export interface ActionSnapshot {
  /** Durable action-plan identifier. */
  readonly planId: string;
  /** Canonical event identity. */
  readonly eventKey: string;
  /** Action configuration identifier. */
  readonly actionId: string;
  /** Configuration revision used for the plan. */
  readonly configRevision: string;
  /** Current lifecycle state. */
  readonly status: ActionPlanStatus;
  /** Number of execution attempts, including expired leases. */
  readonly attempts: number;
  /** Next eligible execution timestamp. */
  readonly availableAt: string;
  /** Lease identifier while running, otherwise undefined. */
  readonly leaseId: string | undefined;
  /** Lease expiration while running, otherwise undefined. */
  readonly leaseExpiresAt: string | undefined;
  /** Last bounded terminal outcome, otherwise undefined. */
  readonly outcome: ActionOutcome | undefined;
  /** Timestamp when the plan was created. */
  readonly createdAt: string;
  /** Timestamp when the plan was last changed. */
  readonly updatedAt: string;
}

/**
 * Complete read-only application projection used by the operator CLI.
 */
export interface ApplicationSnapshot {
  /** Effective normalized configuration. */
  readonly config: ConduitConfig;
  /** Durable source receipts in insertion order. */
  readonly receipts: readonly ReceiptSnapshot[];
  /** Durable canonical events in creation order. */
  readonly events: readonly EventSnapshot[];
  /** Redacted durable source cursors in source identifier order. */
  readonly sourceCursors: readonly SourceCursorSnapshot[];
  /** Durable action plans in creation order. */
  readonly actions: readonly ActionSnapshot[];
}

/**
 * Injectable clock used to make leases and retry scheduling deterministic.
 */
export type Clock = () => Date;
