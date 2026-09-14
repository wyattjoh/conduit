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
export type ObservationMode = "synthetic" | "poll" | "webhook";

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
 * Describes the provider-side effect of an action attempt.
 *
 * `unknown` is durable evidence that a request may have reached the provider and must be
 * reconciled before Conduit sends another request.
 */
export type ActionExternalEffect = "not-sent" | "sent" | "unknown";

/**
 * Providers that can receive a workflow-dispatch request.
 */
export type WorkflowProviderName = "github" | "forgejo";

/**
 * Action kinds supported by the portable runtime.
 */
export type ActionKind = "record" | "workflow-dispatch" | "host-reconciliation";

/**
 * Bounded string values sent as workflow-dispatch inputs.
 */
export type WorkflowInputs = Readonly<Record<string, string>>;

/**
 * A managed host checkout that may be reconciled by a routed action.
 */
export interface HostTargetConfig {
  /** Stable target identifier referenced by host-reconciliation actions. */
  readonly id: string;
  /** Forge provider that owns the canonical repository revision. */
  readonly provider: WorkflowProviderName;
  /** Canonical repository identity on the provider. */
  readonly repository: string;
  /** Absolute path to the persistent managed checkout. */
  readonly checkoutPath: string;
  /** Default branch name that must be checked out and fetched. */
  readonly defaultBranch: string;
  /** Remote name used to fetch the default branch. */
  readonly remote: string;
  /** Named public project operation used to warm the checkout. */
  readonly warmupOperation: string;
  /** Declared Herdr session associated with the project, if one exists. */
  readonly herdrSession: string | undefined;
  /** Named credential reference used only for provider reads, if required. */
  readonly secretRef: string | undefined;
}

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
 * Request used to read one repository default-branch revision and its required checks.
 */
export interface RepositoryRevisionRequest {
  /** Forge provider owning the repository. */
  readonly provider: WorkflowProviderName;
  /** Canonical repository identity. */
  readonly repository: string;
  /** Fully qualified branch ref requested from the provider. */
  readonly ref: string;
  /** Credential resolved only for this provider read, if required. */
  readonly credential: string | undefined;
}

/**
 * Normalized provider response for one exact repository revision.
 */
export interface RepositoryRevisionResponse {
  /** Whether the requested remote branch was found. */
  readonly status: "found" | "not-found";
  /** Exact remote branch revision, or undefined when it was not found. */
  readonly sha: string | undefined;
  /** Required check names selected by the repository policy. */
  readonly requiredChecks: readonly string[];
  /** Check runs evaluated against the returned revision. */
  readonly checkRuns: readonly GitHubCheckRun[];
}

/**
 * Provider-neutral read boundary used to verify an approved managed-repository revision.
 */
export interface RepositoryRevisionProvider {
  /**
   * Read the requested branch head and its required checks.
   *
   * @param request Repository and runtime credential to inspect.
   * @returns A normalized branch revision response.
   */
  getRevision(
    request: RepositoryRevisionRequest,
  ): Promise<RepositoryRevisionResponse>;
}

/**
 * A durable process invocation used by the host reconciler's injected command seam.
 */
export interface ProcessInvocation {
  /** Executable name or absolute path. */
  readonly command: string;
  /** Arguments passed without shell interpolation. */
  readonly args: readonly string[];
  /** Working directory for the process. */
  readonly cwd: string;
  /** Environment overrides, when the operation needs them. */
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
}

/**
 * Captured result from one injected process invocation.
 */
export interface ProcessResult {
  /** Process exit status. */
  readonly exitCode: number;
  /** Captured standard output. */
  readonly stdout: string;
  /** Captured standard error. */
  readonly stderr: string;
}

/**
 * Process boundary used by host reconciliation instead of embedding a shell.
 */
export interface ProcessRunner {
  /**
   * Run one process with argv and a fixed working directory.
   *
   * @param invocation Sanitized process invocation.
   * @returns A captured result, synchronously or asynchronously.
   */
  run(invocation: ProcessInvocation): ProcessResult | Promise<ProcessResult>;
}

/**
 * Filesystem probe used to detect an in-progress Git operation.
 */
export interface ReconciliationFileSystem {
  /**
   * Check whether a Git operation marker exists.
   *
   * @param path Absolute marker path returned by Git.
   * @returns True when the marker exists.
   */
  exists(path: string): boolean;
}

/**
 * Request passed to a configured public project operation before or during warm-up.
 */
export interface ProjectOperationRequest {
  /** Target checkout and public-operation configuration. */
  readonly target: HostTargetConfig;
  /** Exact revision approved by the provider/check boundary. */
  readonly approvedRevision: string;
  /** Canonical event that routed this operation. */
  readonly event: CanonicalEvent;
}

/**
 * Result of the public project-operation active-work inspection.
 */
export interface ProjectOperationInspection {
  /** Whether the project is idle or has conflicting active work. */
  readonly status: "idle" | "busy";
  /** Bounded operator explanation when the project is busy. */
  readonly reason: string | undefined;
}

/**
 * Result returned by a configured public project warm-up operation.
 */
export interface ProjectOperationResult {
  /** Whether the warm-up completed successfully. */
  readonly status: "succeeded" | "failed";
  /** Bounded operation summary. */
  readonly summary: string;
  /** Structured bounded operation evidence. */
  readonly evidence: JsonObject | undefined;
}

/**
 * Public project-operation seam used to inspect active work and warm one managed checkout.
 */
export interface ProjectOperation {
  /**
   * Inspect whether warming this target would conflict with active work.
   *
   * @param request Target and approved revision context.
   * @returns Idle or busy inspection evidence.
   */
  inspect(
    request: ProjectOperationRequest,
  ): ProjectOperationInspection | Promise<ProjectOperationInspection>;
  /**
   * Warm the already fast-forwarded checkout through the project's supported operation.
   *
   * @param request Target and approved revision context.
   * @returns Operation result without any Conduit-specific internals.
   */
  warm(
    request: ProjectOperationRequest,
  ): ProjectOperationResult | Promise<ProjectOperationResult>;
}

/**
 * Public request context for restarting one changed project's declared Herdr session.
 */
export interface ProjectSessionRestartRequest {
  /** Target checkout and declared session configuration. */
  readonly target: HostTargetConfig;
  /** Exact revision approved by the provider/check boundary. */
  readonly approvedRevision: string;
  /** Canonical event that routed this operation. */
  readonly event: CanonicalEvent;
}

/**
 * Injected seam for restarting one changed project's Herdr user unit.
 */
export interface ProjectSessionRestarter {
  /**
   * Restart the target's declared session after warm-up and clean-state verification.
   *
   * @param request Target and approved revision context.
   * @returns Bounded restart result.
   */
  restart(
    request: ProjectSessionRestartRequest,
  ): ProjectOperationResult | Promise<ProjectOperationResult>;
}

/**
 * Durable stages reported by a host-reconciliation action.
 */
export type HostReconciliationStage =
  | "revision-check"
  | "preflight"
  | "fetch"
  | "fast-forward"
  | "warm-up"
  | "post-warm-verification"
  | "restart"
  | "unchanged"
  | "complete";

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
export interface RecordActionConfig {
  /** Stable action identifier. */
  readonly id: string;
  /** Action implementation selected by the executor registry. */
  readonly kind: "record";
  /** Human-readable label included in the bounded terminal outcome. */
  readonly label: string;
  /** Named credential reference, if the action needs one. */
  readonly secretRef: string | undefined;
  /** Maximum number of UTF-8 bytes retained for this action's outcome. */
  readonly maxOutcomeBytes: number;
}

/**
 * Configuration for a provider-neutral workflow-dispatch action.
 */
export interface WorkflowDispatchActionConfig {
  /** Stable action identifier. */
  readonly id: string;
  /** Workflow-dispatch action kind. */
  readonly kind: "workflow-dispatch";
  /** Human-readable label included in the bounded terminal outcome. */
  readonly label: string;
  /** Forge provider that owns the target workflow. */
  readonly provider: WorkflowProviderName;
  /** Repository receiving the workflow dispatch. */
  readonly repository: string;
  /** Workflow file name or provider workflow identifier. */
  readonly workflow: string;
  /** Ref from which the workflow is dispatched. */
  readonly ref: string;
  /** Bounded string inputs, with event placeholders resolved at execution time. */
  readonly inputs: WorkflowInputs;
  /** Named credential reference resolved only while executing the action. */
  readonly secretRef: string;
  /** Maximum number of UTF-8 bytes retained for this action's outcome. */
  readonly maxOutcomeBytes: number;
}

/**
 * Configuration for a host-reconciliation action.
 */
export interface HostReconciliationActionConfig {
  /** Stable action identifier. */
  readonly id: string;
  /** Host-reconciliation action kind. */
  readonly kind: "host-reconciliation";
  /** Human-readable label included in the bounded terminal outcome. */
  readonly label: string;
  /** Managed host target to reconcile. */
  readonly targetId: string;
  /** Maximum number of UTF-8 bytes retained for this action's outcome. */
  readonly maxOutcomeBytes: number;
}

/**
 * Configuration for a GitHub workflow-dispatch action.
 *
 * This compatibility type narrows the shared action contract to the GitHub provider.
 */
export type GitHubWorkflowDispatchActionConfig = Omit<
  WorkflowDispatchActionConfig,
  "provider"
> & {
  readonly provider: "github";
};

/**
 * Configuration for a Forgejo workflow-dispatch action.
 *
 * This type narrows the shared action contract to the Forgejo provider.
 */
export type ForgejoWorkflowDispatchActionConfig = Omit<
  WorkflowDispatchActionConfig,
  "provider"
> & {
  readonly provider: "forgejo";
};

/**
 * Union of action configurations understood by the router and executors.
 */
export type ActionConfig =
  | RecordActionConfig
  | WorkflowDispatchActionConfig
  | HostReconciliationActionConfig;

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
  /** Managed host checkouts available to reconciliation actions. */
  readonly targets: readonly HostTargetConfig[];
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
 * Request used to verify that a configured workflow exists.
 */
export interface WorkflowLookupRequest {
  /** Repository containing the workflow. */
  readonly repository: string;
  /** Workflow file name or provider workflow identifier. */
  readonly workflow: string;
  /** Ref from which the workflow will be dispatched. */
  readonly ref: string;
  /** Credential resolved for this provider read. */
  readonly credential: string;
}

/**
 * Result of a workflow existence check.
 */
export interface WorkflowLookupResponse {
  /** Whether the requested workflow exists and is dispatchable. */
  readonly exists: boolean;
}

/**
 * Runtime-only request sent to a workflow-dispatch provider.
 *
 * The credential is intentionally present only at this execution boundary. It must never be
 * copied into action configuration, input snapshots, outcomes, or logs.
 */
export interface WorkflowDispatchRequest {
  /** Durable action-plan identifier used as a stable reconciliation key. */
  readonly planId: string;
  /** Durable attempt identifier for correlation at the provider boundary. */
  readonly attemptId: string;
  /** Canonical event that triggered the workflow. */
  readonly event: CanonicalEvent;
  /** Repository receiving the dispatch. */
  readonly repository: string;
  /** Workflow file name or provider workflow identifier. */
  readonly workflow: string;
  /** Ref from which the workflow is dispatched. */
  readonly ref: string;
  /** Resolved bounded workflow inputs. */
  readonly inputs: WorkflowInputs;
  /** Stable key used to reconcile an uncertain request. */
  readonly idempotencyKey: string;
  /** Credential resolved only for this provider call. */
  readonly credential: string;
}

/**
 * Runtime-only request used to reconcile a possibly transmitted workflow dispatch.
 */
export interface WorkflowReconciliationRequest extends WorkflowDispatchRequest {
  /** External run identity retained by a prior attempt, when available. */
  readonly externalId: string | undefined;
}

/**
 * Result returned by a workflow-dispatch provider.
 */
export interface WorkflowDispatchResponse {
  /** Whether the provider knows that the request was sent. */
  readonly effect: ActionExternalEffect;
  /** Provider run or request identity, when available. */
  readonly externalId: string | undefined;
}

/**
 * Result returned when reconciling a possibly transmitted workflow dispatch.
 */
export interface WorkflowReconciliationResponse {
  /** Whether a matching external workflow run was found, absent, or remains uncertain. */
  readonly status: "found" | "not-found" | "unknown";
  /** Provider run or request identity, when available. */
  readonly externalId: string | undefined;
}

/**
 * Injected provider-neutral mutation boundary used by workflow-dispatch actions.
 *
 * The provider must implement discovery, dispatch, and reconciliation so Conduit can verify the
 * target and recover safely from an uncertain external effect.
 */
export interface WorkflowProvider {
  /** Confirm that the target workflow exists before sending a mutation. */
  readonly getWorkflow: (
    request: WorkflowLookupRequest,
  ) => Promise<WorkflowLookupResponse>;
  /** Send one workflow dispatch request. */
  readonly dispatch: (
    request: WorkflowDispatchRequest,
  ) => Promise<WorkflowDispatchResponse>;
  /** Reconcile a request whose external effect may be uncertain. */
  readonly reconcile: (
    request: WorkflowReconciliationRequest,
  ) => Promise<WorkflowReconciliationResponse>;
}

/**
 * Compatibility name for the provider-neutral GitHub workflow lookup request.
 *
 * The request carries the target and an execution-time-only credential.
 */
export type GitHubWorkflowLookupRequest = WorkflowLookupRequest;

/**
 * Compatibility name for the provider-neutral GitHub workflow lookup response.
 *
 * The response reports whether the configured workflow can be dispatched.
 */
export type GitHubWorkflowLookupResponse = WorkflowLookupResponse;

/**
 * Compatibility name for the provider-neutral GitHub workflow dispatch request.
 *
 * The credential is present only while the injected provider call is in flight.
 */
export type GitHubWorkflowDispatchRequest = WorkflowDispatchRequest;

/**
 * Compatibility name for the provider-neutral GitHub reconciliation request.
 *
 * The request includes any external identity retained by a previous attempt.
 */
export type GitHubWorkflowReconciliationRequest = WorkflowReconciliationRequest;

/**
 * Compatibility name for the provider-neutral GitHub workflow dispatch response.
 *
 * The response distinguishes sent, not-sent, and uncertain external effects.
 */
export type GitHubWorkflowDispatchResponse = WorkflowDispatchResponse;

/**
 * Compatibility name for the provider-neutral GitHub reconciliation response.
 *
 * The response reports whether a possibly transmitted dispatch was found.
 */
export type GitHubWorkflowReconciliationResponse =
  WorkflowReconciliationResponse;

/**
 * Compatibility name for the provider-neutral GitHub workflow provider.
 *
 * GitHub adapters implement the shared discovery, dispatch, and reconciliation contract.
 */
export type GitHubWorkflowProvider = WorkflowProvider;

/**
 * Forgejo workflow lookup request using the provider-neutral contract.
 *
 * The request carries the target and an execution-time-only credential.
 */
export type ForgejoWorkflowLookupRequest = WorkflowLookupRequest;

/**
 * Forgejo workflow lookup response using the provider-neutral contract.
 *
 * The response reports whether the configured workflow can be dispatched.
 */
export type ForgejoWorkflowLookupResponse = WorkflowLookupResponse;

/**
 * Forgejo workflow dispatch request using the provider-neutral contract.
 *
 * The credential is present only while the injected provider call is in flight.
 */
export type ForgejoWorkflowDispatchRequest = WorkflowDispatchRequest;

/**
 * Forgejo workflow reconciliation request using the provider-neutral contract.
 *
 * The request includes any external identity retained by a previous attempt.
 */
export type ForgejoWorkflowReconciliationRequest =
  WorkflowReconciliationRequest;

/**
 * Forgejo workflow dispatch response using the provider-neutral contract.
 *
 * The response distinguishes sent, not-sent, and uncertain external effects.
 */
export type ForgejoWorkflowDispatchResponse = WorkflowDispatchResponse;

/**
 * Forgejo workflow reconciliation response using the provider-neutral contract.
 *
 * The response reports whether a possibly transmitted dispatch was found.
 */
export type ForgejoWorkflowReconciliationResponse =
  WorkflowReconciliationResponse;

/**
 * Forgejo workflow provider using the provider-neutral contract.
 *
 * Forgejo adapters implement the shared discovery, dispatch, and reconciliation contract.
 */
export type ForgejoWorkflowProvider = WorkflowProvider;

/**
 * Runtime secret lookup boundary.
 *
 * Implementations resolve a named credential from deployment-time injection. The returned value
 * must be used only for the provider call that requested it.
 */
export interface SecretResolver {
  /** Resolve one configured secret name at action execution time. */
  resolve(secretRef: string): Promise<string>;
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
 * Standard identifiers linking an action result to its event-delivery graph.
 */
export interface ActionCorrelation {
  /** Receipt that first established the canonical event. */
  readonly receiptId: string;
  /** Canonical event identity acted upon. */
  readonly eventKey: string;
  /** Route identifiers that selected the action. */
  readonly routeIds: readonly string[];
  /** Configured action identifier. */
  readonly actionId: string;
  /** Durable action-plan identifier. */
  readonly planId: string;
  /** Durable execution-attempt identifier. */
  readonly attemptId: string;
}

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
  /** Standard identifiers correlating this result to the event-delivery graph. */
  readonly correlation: ActionCorrelation | undefined;
  /** Provider or action-specific identifier, if one exists. */
  readonly externalId: string | undefined;
  /** Provider-side effect classification, when the action has one. */
  readonly externalEffect: ActionExternalEffect | undefined;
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
  /** Whether the preceding attempt may have reached the provider. */
  readonly recovery: boolean;
  /** Last attempt outcome available while recovering, if any. */
  readonly previousOutcome: ActionOutcome | undefined;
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
  /** Provider-side effect classification, when known. */
  readonly externalEffect: ActionExternalEffect | undefined;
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
  /** Route identifiers that selected this action, or undefined for legacy callers. */
  readonly routeIds: readonly string[] | undefined;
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
  /** Whether the preceding attempt may have reached the provider. */
  readonly recovery: boolean;
  /** Last attempt outcome available while recovering, if any. */
  readonly previousOutcome: ActionOutcome | undefined;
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
  /** External-effect classification for this attempt. */
  readonly externalEffect: ActionExternalEffect;
}

/**
 * Read-only receipt projection for the operator CLI and dashboard seam.
 */
export interface ReceiptSnapshot extends SourceReceipt {
  /** Observation path that produced the durable receipt. */
  readonly observationMode: ObservationMode;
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
 * Durable lifecycle states for one action execution attempt.
 */
export type ActionAttemptStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "blocked"
  | "expired";

/**
 * Read-only execution-attempt projection for operator inspection.
 */
export interface ActionAttemptSnapshot {
  /** Durable attempt identifier. */
  readonly attemptId: string;
  /** Durable action-plan identifier. */
  readonly planId: string;
  /** One-based attempt number for the action plan. */
  readonly attemptNumber: number;
  /** Lease identifier assigned to this attempt. */
  readonly leaseId: string;
  /** Attempt lifecycle state. */
  readonly status: ActionAttemptStatus;
  /** Provider-side effect classification recorded for the attempt. */
  readonly externalEffect: ActionExternalEffect;
  /** Timestamp at which the attempt started. */
  readonly startedAt: string;
  /** Timestamp at which the attempt finished, or undefined while running. */
  readonly finishedAt: string | undefined;
  /** Bounded result evidence, or undefined for an unfinished attempt. */
  readonly outcome: ActionOutcome | undefined;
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
  /** Route identifiers that selected this action. */
  readonly routeIds: readonly string[];
  /** Configuration revision used for the plan. */
  readonly configRevision: string;
  /** Current lifecycle state. */
  readonly status: ActionPlanStatus;
  /** Number of execution attempts, including expired leases. */
  readonly attempts: number;
  /** Durable attempt history in attempt-number order. */
  readonly attemptHistory: readonly ActionAttemptSnapshot[];
  /** Next eligible execution timestamp. */
  readonly availableAt: string;
  /** Lease identifier while running, otherwise undefined. */
  readonly leaseId: string | undefined;
  /** Lease expiration while running, otherwise undefined. */
  readonly leaseExpiresAt: string | undefined;
  /** External-effect classification from the latest attempt, if one exists. */
  readonly lastExternalEffect: ActionExternalEffect | undefined;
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
