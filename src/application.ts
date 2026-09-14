import { randomUUID } from "node:crypto";
import { DEFAULT_POLL_INTERVAL_MS } from "./config.ts";
import { EventLedger, sourceCursorSnapshot } from "./ledger.ts";
import {
  classifyGitHubProviderError,
  GitHubProviderError,
  githubRevisionState,
  parseGitHubPollResponse,
} from "./github.ts";
import { planReceipt } from "./routing.ts";
import type {
  ActionExecutionResult,
  ActionExecutor,
  ActionRunResult,
  ApplicationSnapshot,
  ClaimedAction,
  Clock,
  ConduitConfig,
  EventState,
  GitHubPollResponse,
  GitHubSourceProvider,
  IngestionResult,
  JsonObject,
  ObservationMode,
  PollingHandle,
  PollTimer,
  SourceConfig,
  SourceCursor,
  SourcePollResult,
  SourceProvider,
  SourceReceipt,
  SecretResolver,
  WorkflowProvider,
} from "./types.ts";
import { DefaultActionExecutor } from "./executors.ts";
import type { HostReconciliationDependencies } from "./reconciliation.ts";
import { isValidIsoTimestamp as isValidDateString } from "./time.ts";
import {
  parseRelayMailboxBatch,
  relayReceiptToSourceReceipt,
  RelayClientError,
} from "./relay.ts";
import type {
  RelayMailboxBatch,
  RelayMailboxClient,
  RelayMailboxReadRequest,
  RelayReceipt,
} from "./relay.ts";

const DEFAULT_LEASE_DURATION_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_MAX_OUTCOME_BYTES = 4_096;
const MAX_RECEIPT_PAYLOAD_BYTES = 32_768;
/**
 * Runtime dependencies and durable-store settings for a Conduit application.
 */
export interface ConduitApplicationOptions {
  /** SQLite filename, or `:memory:` for an isolated process. */
  readonly databasePath: string;
  /** Action implementation used for leased plans, or undefined for the recording adapter. */
  readonly executor: ActionExecutor | undefined;
  /** Injected GitHub polling boundary, or undefined when polling is not used. */
  readonly githubProvider: GitHubSourceProvider | undefined;
  /** Injected GitHub workflow mutation boundary, or undefined when GitHub actions are not used. */
  readonly githubWorkflowProvider: WorkflowProvider | undefined;
  /** Injected Forgejo workflow mutation boundary, or undefined when Forgejo actions are not used. */
  readonly forgejoWorkflowProvider: WorkflowProvider | undefined;
  /** Runtime named-secret resolver for GitHub actions and compatibility callers. */
  readonly secretResolver: SecretResolver | undefined;
  /** Runtime named-secret resolver scoped to Forgejo actions, or undefined when unavailable. */
  readonly forgejoSecretResolver: SecretResolver | undefined;
  /** Injectable current-time function, or undefined for the system clock. */
  readonly now: Clock | undefined;
  /** Scheduler used for action lease heartbeats, or undefined for the process timer. */
  readonly leaseTimer: PollTimer | undefined;
  /** Lease duration in milliseconds, or undefined for the bootstrap default. */
  readonly leaseDurationMs: number | undefined;
  /** Maximum attempts for failed actions, or undefined for the bootstrap default. */
  readonly maxAttempts: number | undefined;
  /** Base retry delay in milliseconds, or undefined for the bootstrap default. */
  readonly retryBaseDelayMs: number | undefined;
  /** Maximum retained outcome size in bytes, or undefined for the bootstrap default. */
  readonly maxOutcomeBytes: number | undefined;
  /** Whether this application owns the database process lease, or undefined for true. */
  readonly acquireProcessLease: boolean | undefined;
  /** Host-reconciliation dependencies, or undefined when that action kind is unavailable. */
  readonly hostReconciliation: HostReconciliationDependencies | undefined;
}

/**
 * Create complete application options with deterministic bootstrap defaults.
 *
 * @param databasePath SQLite filename used by the application.
 * @returns Options suitable for passing to ConduitApplication.
 */
export function defaultApplicationOptions(
  databasePath: string,
): ConduitApplicationOptions {
  return {
    databasePath,
    executor: undefined,
    githubProvider: undefined,
    githubWorkflowProvider: undefined,
    forgejoWorkflowProvider: undefined,
    secretResolver: undefined,
    forgejoSecretResolver: undefined,
    now: undefined,
    leaseTimer: undefined,
    leaseDurationMs: DEFAULT_LEASE_DURATION_MS,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    retryBaseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
    maxOutcomeBytes: DEFAULT_MAX_OUTCOME_BYTES,
    acquireProcessLease: true,
    hostReconciliation: undefined,
  };
}

/**
 * A malformed or mismatched source receipt rejected before it reaches the ledger.
 */
export class ReceiptValidationError extends Error {
  /** Individual receipt validation messages. */
  readonly issues: readonly string[];

  /**
   * Create a receipt validation error.
   *
   * @param issues Validation messages collected from the receipt.
   */
  constructor(issues: readonly string[]) {
    super(
      `Invalid source receipt:\n${issues.map((issue) => `- ${issue}`).join("\n")}`,
    );
    this.name = "ReceiptValidationError";
    this.issues = issues;
  }
}

/**
 * Parse a JSON source receipt before applying source-specific configuration checks.
 *
 * @param document JSON-compatible source receipt input.
 * @returns A normalized source receipt with undefined fields made explicit.
 * @throws ReceiptValidationError when the receipt shape is invalid.
 */
export function parseSourceReceipt(document: unknown): SourceReceipt {
  const issues: string[] = [];
  if (
    typeof document !== "object" ||
    document === null ||
    Array.isArray(document)
  ) {
    throw new ReceiptValidationError(["receipt must be an object"]);
  }
  const record = document as Record<string, unknown>;
  const receiptId = requiredReceiptString(
    record.receiptId,
    "receiptId",
    issues,
  );
  const sourceId = requiredReceiptString(record.sourceId, "sourceId", issues);
  const provider = receiptProvider(record.provider, issues);
  const repository = requiredReceiptString(
    record.repository,
    "repository",
    issues,
  );
  const ref = requiredReceiptString(record.ref, "ref", issues);
  const sha = requiredReceiptString(record.sha, "sha", issues);
  const state = receiptState(record.state, issues);
  const observedAt = requiredReceiptString(
    record.observedAt,
    "observedAt",
    issues,
  );
  if (observedAt !== "" && !isValidDateString(observedAt)) {
    issues.push(
      "observedAt must match YYYY-MM-DDTHH:mm:ss[.fraction](Z|+/-HH:MM)",
    );
  }
  const deliveryId = optionalReceiptString(
    record.deliveryId,
    "deliveryId",
    issues,
  );
  const payload = optionalPayload(record.payload, issues);

  if (issues.length > 0) {
    throw new ReceiptValidationError(issues);
  }

  return {
    receiptId,
    deliveryId,
    sourceId,
    provider,
    repository,
    ref,
    sha,
    state,
    observedAt,
    payload,
  };
}

/**
 * Error raised when a requested source cannot be polled by the application.
 */
export class SourcePollValidationError extends Error {
  /** Individual source-poll validation messages. */
  readonly issues: readonly string[];

  /**
   * Create a source-poll validation error.
   *
   * @param issues Validation messages collected before provider access.
   */
  constructor(issues: readonly string[]) {
    super(
      `Invalid source poll:\n${issues.map((issue) => `- ${issue}`).join("\n")}`,
    );
    this.name = "SourcePollValidationError";
    this.issues = issues;
  }
}

/**
 * One relay receipt and the durable local ingestion result it produced.
 */
export interface RelayReceiptIngestion {
  /** Receipt read from the authenticated relay mailbox. */
  readonly receipt: RelayReceipt;
  /** Existing Conduit ledger insertion and deduplication details. */
  readonly ingestion: IngestionResult;
}

/**
 * Result of one ordered relay batch ingestion cycle.
 */
export interface RelayBatchIngestionResult {
  /** Configured GitHub source receiving the relay receipts. */
  readonly sourceId: string;
  /** Cursor supplied to the mailbox read. */
  readonly cursor: string;
  /** Cursor returned by the mailbox after this page. */
  readonly nextCursor: string;
  /** Whether the mailbox has another page after this one. */
  readonly hasMore: boolean;
  /** Whether the page was acknowledged after all local writes completed. */
  readonly acknowledged: boolean;
  /** Immediate exact-check poll triggered by newly accepted webhook receipts, if available. */
  readonly poll: SourcePollResult | undefined;
  /** Durable local result for every receipt in this page. */
  readonly receipts: readonly RelayReceiptIngestion[];
}

/**
 * Portable Conduit application coordinating configuration, routing, and durable execution.
 */
export class ConduitApplication {
  private readonly config: ConduitConfig;
  private readonly ledger: EventLedger;
  private readonly executor: ActionExecutor;
  private readonly githubProvider: GitHubSourceProvider | undefined;
  private readonly now: Clock;
  private readonly leaseTimer: PollTimer;
  private readonly leaseDurationMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxOutcomeBytes: number;
  private readonly pollQueues = new Map<string, Promise<void>>();
  private pollInProgress = false;

  /**
   * Open an application against a durable SQLite ledger.
   *
   * @param config Validated effective configuration.
   * @param options Runtime dependencies and persistence settings.
   */
  constructor(config: ConduitConfig, options: ConduitApplicationOptions);

  /**
   * Open an application with default runtime settings and the recording executor.
   *
   * @param config Validated effective configuration.
   * @param databasePath SQLite filename used by the application.
   */
  constructor(config: ConduitConfig, databasePath: string);

  constructor(
    config: ConduitConfig,
    optionsOrDatabasePath: ConduitApplicationOptions | string,
  ) {
    const options =
      typeof optionsOrDatabasePath === "string"
        ? defaultApplicationOptions(optionsOrDatabasePath)
        : optionsOrDatabasePath;
    if (options.databasePath.trim().length === 0) {
      throw new RangeError("databasePath must be a non-empty string");
    }

    const now = options.now ?? (() => new Date());
    const leaseDurationMs = positiveIntegerOrDefault(
      options.leaseDurationMs,
      DEFAULT_LEASE_DURATION_MS,
      "leaseDurationMs",
    );
    const maxAttempts = positiveIntegerOrDefault(
      options.maxAttempts,
      DEFAULT_MAX_ATTEMPTS,
      "maxAttempts",
    );
    const retryBaseDelayMs = nonNegativeIntegerOrDefault(
      options.retryBaseDelayMs,
      DEFAULT_RETRY_BASE_DELAY_MS,
      "retryBaseDelayMs",
    );
    const maxOutcomeBytes = positiveIntegerOrDefault(
      options.maxOutcomeBytes,
      DEFAULT_MAX_OUTCOME_BYTES,
      "maxOutcomeBytes",
    );
    if (maxOutcomeBytes < 128) {
      throw new RangeError("maxOutcomeBytes must be at least 128 bytes");
    }

    this.config = config;
    this.now = now;
    this.leaseTimer = options.leaseTimer ?? systemPollTimer;
    this.leaseDurationMs = leaseDurationMs;
    this.maxAttempts = maxAttempts;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.maxOutcomeBytes = maxOutcomeBytes;
    this.ledger = new EventLedger(
      options.databasePath,
      now,
      options.acquireProcessLease ?? true,
    );
    this.executor =
      options.executor ??
      new DefaultActionExecutor(
        options.githubWorkflowProvider,
        options.secretResolver,
        options.forgejoWorkflowProvider,
        options.forgejoSecretResolver,
        options.hostReconciliation === undefined
          ? undefined
          : { ...options.hostReconciliation, targets: config.targets },
      );
    this.githubProvider = options.githubProvider;
    if (options.acquireProcessLease ?? true) {
      this.ledger.recoverExpiredLeases(
        this.currentTime(),
        this.maxAttempts,
        this.maxOutcomeBytes,
      );
    }
  }

  /**
   * Persist and route one synthetic source receipt.
   *
   * @param receipt Normalized source receipt to accept.
   * @returns Receipt, canonical-event, and action-plan insertion details.
   * @throws ReceiptValidationError when the receipt does not match its configured source.
   */
  ingestReceipt(receipt: SourceReceipt): IngestionResult {
    return this.ingestConfiguredReceipt(receipt, "synthetic");
  }

  /**
   * Persist one normalized Cloudflare relay receipt through the durable local receipt seam.
   *
   * Relay receipts are deliberately `not-green`; the existing exact-check polling path remains
   * responsible for promoting a revision to a green canonical event.
   *
   * @param receipt Normalized GitHub receipt read from the relay mailbox.
   * @returns Receipt, canonical-event, and action-plan insertion details.
   * @throws ReceiptValidationError when the receipt does not match its configured source.
   */
  ingestRelayReceipt(receipt: SourceReceipt): IngestionResult {
    return this.ingestConfiguredReceipt(receipt, "webhook");
  }

  /**
   * Read one authenticated relay page, durably ingest every receipt, then acknowledge the page.
   *
   * If local source validation or persistence fails, acknowledgment is not attempted. Replaying a
   * previously acknowledged page is safe because the existing ledger receipt boundary is
   * idempotent; replay pages are never acknowledged by this method.
   *
   * @param sourceId Configured GitHub source receiving the relay observations.
   * @param client Authenticated ordered-mailbox client.
   * @param request Cursor, page-size, and replay options; the configured source selects the partition.
   * @returns Per-receipt durable results and acknowledgment state.
   */
  async ingestRelayBatch(
    sourceId: string,
    client: RelayMailboxClient,
    request: RelayMailboxReadRequest = {
      partition: undefined,
      cursor: undefined,
      limit: undefined,
      replay: false,
    },
  ): Promise<RelayBatchIngestionResult> {
    const source = this.validateRelaySource(sourceId);
    const partition = {
      repository: source.repository,
      ref: source.ref,
    };
    const rawBatch = await client.readBatch({ ...request, partition });
    let batch: RelayMailboxBatch;
    try {
      batch = parseRelayMailboxBatch(rawBatch, request.cursor ?? "0");
    } catch {
      throw new RelayClientError("invalid-response");
    }
    const receipts: RelayReceiptIngestion[] = [];
    for (const relayReceipt of batch.receipts) {
      const ingestion = this.ingestRelayReceipt(
        relayReceiptToSourceReceipt(relayReceipt, sourceId),
      );
      receipts.push({ receipt: relayReceipt, ingestion });
    }

    let acknowledged = false;
    const lastReceipt = batch.receipts[batch.receipts.length - 1];
    if (lastReceipt !== undefined && !request.replay) {
      await client.acknowledge({
        partition,
        cursor: String(lastReceipt.sequence),
      });
      acknowledged = true;
    }

    const acceptedWebhook = receipts.some(
      ({ ingestion }) => ingestion.receiptAccepted,
    );
    const poll =
      acceptedWebhook && this.githubProvider !== undefined
        ? await this.pollGitHubSourceWithOptions(sourceId, true)
        : undefined;
    return {
      sourceId,
      cursor: batch.cursor,
      nextCursor: batch.nextCursor,
      hasMore: batch.hasMore,
      acknowledged,
      poll,
      receipts,
    };
  }

  /**
   * Poll one configured GitHub source and persist its observation and cursor atomically.
   *
   * The injected provider must return the branch head and required-check results for one
   * relevant revision. Only successful required checks belonging to that exact SHA produce a
   * green canonical event. Provider and response failures are retained as bounded source health
   * evidence while the last successful cursor remains available for the next request. Calls for
   * the same source are serialized across manual and scheduled pollers so each provider request
   * observes the cursor persisted by the preceding call.
   *
   * @param sourceId Configured GitHub source identifier.
   * @returns Poll outcome, durable cursor, and optional routed-ingestion result.
   * @throws SourcePollValidationError when the source or provider boundary is unavailable.
   */
  async pollGitHubSource(sourceId: string): Promise<SourcePollResult> {
    return this.pollGitHubSourceWithOptions(sourceId, false);
  }

  /**
   * Force an immediate poll of every configured GitHub source that allows polling.
   *
   * Unlike {@link pollDueSources}, this operation deliberately ignores each source's
   * persisted poll interval and omits the conditional cursor from provider requests. Results
   * and pending actions still use the same durable receipt, ledger, and executor seams as a
   * scheduled cycle.
   *
   * @returns Results for every configured pollable GitHub source.
   */
  async pollAllGitHubSources(): Promise<readonly SourcePollResult[]> {
    if (this.pollInProgress) {
      return [];
    }
    this.pollInProgress = true;
    try {
      const results: SourcePollResult[] = [];
      for (const source of this.config.sources) {
        if (
          source.provider !== "github" ||
          !source.observationModes.includes("poll")
        ) {
          continue;
        }
        results.push(await this.pollGitHubSourceWithOptions(source.id, true));
      }
      return results;
    } finally {
      this.pollInProgress = false;
    }
  }

  private async pollGitHubSourceWithOptions(
    sourceId: string,
    force: boolean,
  ): Promise<SourcePollResult> {
    const source = this.config.sources.find(
      (candidate) => candidate.id === sourceId,
    );
    const validationIssues: string[] = [];
    if (source === undefined) {
      validationIssues.push(`sourceId references unknown source '${sourceId}'`);
    } else {
      if (source.provider !== "github") {
        validationIssues.push(
          `source '${source.id}' is not configured with the GitHub provider`,
        );
      }
      if (!source.observationModes.includes("poll")) {
        validationIssues.push(
          `source '${source.id}' does not allow polling observations`,
        );
      }
    }
    if (this.githubProvider === undefined) {
      validationIssues.push(
        "a GitHub source provider must be injected to poll",
      );
    }
    const provider = this.githubProvider;
    if (
      validationIssues.length > 0 ||
      source === undefined ||
      provider === undefined
    ) {
      throw new SourcePollValidationError(validationIssues);
    }

    return this.enqueueGitHubPoll(source, provider, force);
  }

  private enqueueGitHubPoll(
    source: SourceConfig,
    provider: GitHubSourceProvider,
    force: boolean,
  ): Promise<SourcePollResult> {
    const previous = this.pollQueues.get(source.id) ?? Promise.resolve();
    const current = previous.then(() =>
      this.pollGitHubSourceSerial(source, provider, force),
    );
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    this.pollQueues.set(source.id, settled);
    return current.finally(() => {
      if (this.pollQueues.get(source.id) === settled) {
        this.pollQueues.delete(source.id);
      }
    });
  }

  private async pollGitHubSourceSerial(
    source: SourceConfig,
    provider: GitHubSourceProvider,
    force: boolean,
  ): Promise<SourcePollResult> {
    const polledAt = this.currentTime();
    const polledAtIso = polledAt.toISOString();
    const previousCursor = this.ledger.getSourceCursor(source.id);
    let providerResponse: unknown;
    try {
      providerResponse = await provider.poll({
        source,
        cursor: force ? undefined : previousCursor,
      });
    } catch (error) {
      return this.recordPollError(source, previousCursor, error, polledAtIso);
    }

    let response: ReturnType<typeof parseGitHubPollResponse>;
    try {
      response = parseGitHubPollResponse(providerResponse);
    } catch (error) {
      return this.recordPollError(source, previousCursor, error, polledAtIso);
    }

    if (response.status === "not-modified") {
      const cursor = this.makeSuccessfulCursor(
        source,
        previousCursor,
        response,
        previousCursor?.headSha,
        polledAtIso,
      );
      const persistedCursor = this.ledger.recordSourceCursor(cursor);
      return {
        sourceId: source.id,
        status: "not-modified",
        sha: persistedCursor.headSha,
        receiptId: undefined,
        ingestion: undefined,
        cursor: sourceCursorSnapshot(persistedCursor),
        error: undefined,
      };
    }

    const sha = response.sha;
    if (sha === undefined) {
      return this.recordPollError(
        source,
        previousCursor,
        new GitHubProviderError(
          "invalid-response",
          "GitHub provider omitted the revision SHA",
        ),
        polledAtIso,
      );
    }
    const observedAt = response.observedAt ?? polledAtIso;
    if (!isValidDateString(observedAt)) {
      return this.recordPollError(
        source,
        previousCursor,
        new GitHubProviderError(
          "invalid-response",
          "GitHub provider returned an invalid observation timestamp",
        ),
        polledAtIso,
      );
    }

    const state = githubRevisionState(
      sha,
      response.requiredChecks,
      response.checkRuns,
    );
    const receipt: SourceReceipt = {
      receiptId: `github-poll-${source.id}-${randomUUID()}`,
      deliveryId: response.deliveryId,
      sourceId: source.id,
      provider: source.provider,
      repository: source.repository,
      ref: source.ref,
      sha,
      state,
      observedAt,
      payload: {
        source: "github-poll",
        requiredCheckCount: response.requiredChecks.length,
        checkRunCount: response.checkRuns.length,
      },
    };
    try {
      this.validateReceipt(receipt, "poll");
    } catch (error) {
      return this.recordPollError(
        source,
        previousCursor,
        new GitHubProviderError("invalid-response", errorMessage(error)),
        polledAtIso,
      );
    }

    const eventAndPlans =
      state === "green"
        ? planReceipt(this.config, receipt, polledAt)
        : undefined;
    const cursor = this.makeSuccessfulCursor(
      source,
      previousCursor,
      response,
      sha,
      polledAtIso,
    );
    const ingestion = this.ledger.recordReceiptAndPlans(
      receipt,
      eventAndPlans?.event,
      eventAndPlans?.plans ?? [],
      polledAt,
      cursor,
      "poll",
    );
    return {
      sourceId: source.id,
      status: state,
      sha,
      receiptId: receipt.receiptId,
      ingestion,
      cursor: sourceCursorSnapshot(cursor),
      error: undefined,
    };
  }

  /**
   * Poll every configured GitHub source whose interval has elapsed.
   *
   * Sources are processed serially. A source with no cursor is due immediately; a source with a
   * durable cursor is due only after its configured interval. Calling pollGitHubSource directly
   * remains the immediate poll-now operation and does not wait for the interval.
   *
   * @returns Results for each source that was due during this call.
   */
  async pollDueSources(): Promise<readonly SourcePollResult[]> {
    if (this.pollInProgress) {
      return [];
    }
    this.pollInProgress = true;
    try {
      const now = this.currentTime();
      const results: SourcePollResult[] = [];
      for (const source of this.config.sources) {
        if (
          source.provider !== "github" ||
          !source.observationModes.includes("poll")
        ) {
          continue;
        }
        const cursor = this.ledger.getSourceCursor(source.id);
        if (
          !isPollDue(
            cursor,
            source.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
            now,
          )
        ) {
          continue;
        }
        results.push(await this.pollGitHubSource(source.id));
      }
      return results;
    } finally {
      this.pollInProgress = false;
    }
  }

  /**
   * Start a recurring, serial source-poll scheduler.
   *
   * The scheduler invokes an immediate due cycle and then checks due sources at the shortest
   * configured polling interval. Provider failures are represented in poll results. Unexpected
   * cycle failures are retained and surfaced when the returned handle is stopped.
   *
   * @param timer Timer boundary, or undefined to use the process timer.
   * @returns A handle that stops future cycles and drains cycles already in flight.
   */
  startPolling(timer: PollTimer = systemPollTimer): PollingHandle {
    const intervalMs = shortestPollInterval(this.config);
    const inFlight = new Set<Promise<readonly SourcePollResult[]>>();
    let stopped = false;
    let stopPromise: Promise<void> | undefined;
    let schedulerFailed = false;
    let schedulerError: unknown;
    const poll = (): void => {
      if (stopped) {
        return;
      }
      const cycle = this.pollDueSources();
      inFlight.add(cycle);
      void cycle.then(
        () => {
          inFlight.delete(cycle);
        },
        (error) => {
          schedulerFailed = true;
          schedulerError = error;
          inFlight.delete(cycle);
        },
      );
    };
    const handle = timer.setInterval(poll, intervalMs);
    poll();
    return {
      stop: (): Promise<void> => {
        if (stopPromise !== undefined) {
          return stopPromise;
        }
        stopped = true;
        let timerFailed = false;
        let timerError: unknown;
        try {
          timer.clearInterval(handle);
        } catch (error) {
          timerFailed = true;
          timerError = error;
        }
        stopPromise = (async () => {
          while (inFlight.size > 0) {
            await Promise.allSettled([...inFlight]);
          }
          if (timerFailed) {
            throw timerError;
          }
          if (schedulerFailed) {
            throw schedulerError;
          }
        })();
        return stopPromise;
      },
    };
  }

  /**
   * Claim one ready action without executing it.
   *
   * This operation is useful to model a process interruption in tests and to expose the lease
   * boundary to a future worker loop.
   *
   * @returns A claimed action, or undefined when no action is ready.
   */
  claimNextAction(): ClaimedAction | undefined {
    return this.ledger.claimNextAction(
      this.currentTime(),
      this.leaseDurationMs,
      this.maxAttempts,
      this.maxOutcomeBytes,
    );
  }

  /**
   * Execute the oldest ready action through the public executor boundary.
   *
   * @returns The attempt result, or undefined when no action is ready.
   */
  async runNextAction(): Promise<ActionRunResult | undefined> {
    const claim = this.claimNextAction();
    if (claim === undefined) {
      return undefined;
    }

    let executionResult: ActionExecutionResult;
    let leaseHeartbeatLost = false;
    const heartbeatInterval = this.leaseTimer.setInterval(
      () => {
        try {
          this.ledger.renewActionLease(
            claim,
            this.currentTime(),
            this.leaseDurationMs,
          );
        } catch {
          leaseHeartbeatLost = true;
        }
      },
      Math.max(1, Math.floor(this.leaseDurationMs / 3)),
    );
    try {
      try {
        executionResult = await this.executor.execute({
          planId: claim.planId,
          attemptId: claim.attemptId,
          event: claim.event,
          action: claim.action,
          input: claim.input,
          startedAt: claim.startedAt,
          recovery: claim.recovery,
          previousOutcome: claim.previousOutcome,
        });
      } catch (error) {
        executionResult = {
          status: "failed",
          summary: errorMessage(error),
          evidence: undefined,
          externalId: undefined,
          externalEffect: "unknown",
        };
      }
    } finally {
      this.leaseTimer.clearInterval(heartbeatInterval);
    }

    if (leaseHeartbeatLost) {
      executionResult = {
        status: "failed",
        summary: "Action lease was lost during execution",
        evidence: { reason: "lease-lost" },
        externalId: executionResult.externalId,
        externalEffect: "unknown",
      };
    }

    return this.ledger.completeAction(
      claim,
      executionResult,
      this.currentTime(),
      this.maxAttempts,
      this.retryBaseDelayMs,
      Math.min(this.maxOutcomeBytes, claim.action.maxOutcomeBytes),
    );
  }

  /**
   * Execute ready actions serially until the queue is empty or a retry is scheduled in the future.
   *
   * @returns Results for each attempt made during this call.
   */
  async runPendingActions(): Promise<readonly ActionRunResult[]> {
    const results: ActionRunResult[] = [];
    while (true) {
      const result = await this.runNextAction();
      if (result === undefined) {
        return results;
      }
      results.push(result);
      if (result.status === "retrying") {
        return results;
      }
    }
  }

  /**
   * Return effective configuration and durable execution state for operator inspection.
   *
   * @returns A read-only application snapshot.
   */
  inspect(): ApplicationSnapshot {
    return this.ledger.snapshot(this.config);
  }

  /**
   * Close the durable ledger and release the SQLite connection.
   */
  close(): void {
    this.ledger.close();
  }

  private makeSuccessfulCursor(
    source: SourceConfig,
    previousCursor: SourceCursor | undefined,
    response: GitHubPollResponse,
    headSha: string | undefined,
    polledAtIso: string,
  ): SourceCursor {
    const prior = matchingCursor(source, previousCursor)
      ? previousCursor
      : undefined;
    return {
      ...sourceCursorIdentity(source),
      providerCursor: response.providerCursor ?? prior?.providerCursor,
      headSha: headSha ?? prior?.headSha,
      etag: response.etag ?? prior?.etag,
      lastModified: response.lastModified ?? prior?.lastModified,
      lastSuccessfulPollAt: polledAtIso,
      lastPolledAt: polledAtIso,
      lastError: undefined,
    };
  }

  private recordPollError(
    source: SourceConfig,
    previousCursor: SourceCursor | undefined,
    error: unknown,
    polledAtIso: string,
  ): SourcePollResult {
    const pollError = classifyGitHubProviderError(error, polledAtIso);
    const prior = matchingCursor(source, previousCursor)
      ? previousCursor
      : undefined;
    const cursor = this.ledger.recordSourceCursor({
      ...sourceCursorIdentity(source),
      providerCursor: prior?.providerCursor,
      headSha: prior?.headSha,
      etag: prior?.etag,
      lastModified: prior?.lastModified,
      lastSuccessfulPollAt: prior?.lastSuccessfulPollAt,
      lastPolledAt: polledAtIso,
      lastError: pollError,
    });
    return {
      sourceId: source.id,
      status: "error",
      sha: cursor.headSha,
      receiptId: undefined,
      ingestion: undefined,
      cursor: sourceCursorSnapshot(cursor),
      error: pollError,
    };
  }

  private validateRelaySource(sourceId: string): SourceConfig {
    const source = this.config.sources.find(
      (candidate) => candidate.id === sourceId,
    );
    const issues: string[] = [];
    if (source === undefined) {
      issues.push(`sourceId references unknown source '${sourceId}'`);
    } else {
      if (source.provider !== "github") {
        issues.push(
          `source '${source.id}' is not configured with the GitHub provider`,
        );
      }
      if (!source.observationModes.includes("webhook")) {
        issues.push(
          `source '${source.id}' does not allow webhook observations`,
        );
      }
    }
    if (issues.length > 0 || source === undefined) {
      throw new ReceiptValidationError(issues);
    }
    return source;
  }

  private ingestConfiguredReceipt(
    receipt: SourceReceipt,
    observationMode: ObservationMode,
  ): IngestionResult {
    this.validateReceipt(receipt, observationMode);
    const receivedAt = this.currentTime();
    const eventAndPlans =
      receipt.state === "green"
        ? planReceipt(this.config, receipt, receivedAt)
        : undefined;
    return this.ledger.recordReceiptAndPlans(
      receipt,
      eventAndPlans?.event,
      eventAndPlans?.plans ?? [],
      receivedAt,
      undefined,
      observationMode,
    );
  }

  private validateReceipt(
    receipt: SourceReceipt,
    observationMode: ObservationMode,
  ): void {
    const issues: string[] = [];
    const source = this.config.sources.find(
      (candidate) => candidate.id === receipt.sourceId,
    );

    if (source === undefined) {
      issues.push(`sourceId references unknown source '${receipt.sourceId}'`);
    } else {
      if (receipt.provider !== source.provider) {
        issues.push(
          `provider must match source '${source.id}' (${source.provider})`,
        );
      }
      if (receipt.repository !== source.repository) {
        issues.push(
          `repository must match source '${source.id}' (${source.repository})`,
        );
      }
      if (receipt.ref !== source.ref) {
        issues.push(`ref must match source '${source.id}' (${source.ref})`);
      }
      if (!source.observationModes.includes(observationMode)) {
        issues.push(
          `source '${source.id}' does not allow ${observationMode} observations`,
        );
      }
    }

    if (!nonEmptyString(receipt.receiptId)) {
      issues.push("receiptId must be a non-empty string");
    }
    if (
      receipt.deliveryId !== undefined &&
      !nonEmptyString(receipt.deliveryId)
    ) {
      issues.push("deliveryId must be undefined or a non-empty string");
    }
    if (!nonEmptyString(receipt.repository)) {
      issues.push("repository must be a non-empty string");
    }
    if (!nonEmptyString(receipt.ref)) {
      issues.push("ref must be a non-empty string");
    }
    if (!nonEmptyString(receipt.sha) || receipt.sha.includes("/")) {
      issues.push("sha must be a non-empty string without '/'");
    }
    if (receipt.state !== "green" && receipt.state !== "not-green") {
      issues.push("state must be 'green' or 'not-green'");
    }
    if (!isValidDateString(receipt.observedAt)) {
      issues.push(
        "observedAt must match YYYY-MM-DDTHH:mm:ss[.fraction](Z|+/-HH:MM)",
      );
    }
    if (receipt.payload !== undefined) {
      try {
        const serialized = JSON.stringify(receipt.payload);
        if (
          serialized === undefined ||
          byteLength(serialized) > MAX_RECEIPT_PAYLOAD_BYTES
        ) {
          issues.push(
            `payload must serialize to no more than ${MAX_RECEIPT_PAYLOAD_BYTES} bytes`,
          );
        }
      } catch {
        issues.push("payload must be JSON serializable");
      }
    }

    if (issues.length > 0) {
      throw new ReceiptValidationError(issues);
    }
  }

  private currentTime(): Date {
    const current = this.now();
    if (!(current instanceof Date) || Number.isNaN(current.getTime())) {
      throw new RangeError("now must return a valid Date");
    }
    return current;
  }
}

function requiredReceiptString(
  value: unknown,
  name: string,
  issues: string[],
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push(`${name} must be a non-empty string`);
    return "";
  }
  return value;
}

function optionalReceiptString(
  value: unknown,
  name: string,
  issues: string[],
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requiredReceiptString(value, name, issues);
}

function receiptProvider(value: unknown, issues: string[]): SourceProvider {
  if (value === "synthetic" || value === "github") {
    return value;
  }
  issues.push("provider must be 'synthetic' or 'github'");
  return "synthetic";
}

function receiptState(value: unknown, issues: string[]): EventState {
  if (value === "green" || value === "not-green") {
    return value;
  }
  issues.push("state must be 'green' or 'not-green'");
  return "not-green";
}

function optionalPayload(
  value: unknown,
  issues: string[],
): JsonObject | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    issues.push("payload must be a JSON object when provided");
    return undefined;
  }
  return value as JsonObject;
}

function positiveIntegerOrDefault(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeIntegerOrDefault(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

const systemPollTimer: PollTimer = {
  setInterval: (callback, intervalMs) =>
    globalThis.setInterval(callback, intervalMs),
  clearInterval: (handle) =>
    globalThis.clearInterval(
      handle as ReturnType<typeof globalThis.setInterval>,
    ),
};

function shortestPollInterval(config: ConduitConfig): number {
  const intervals = config.sources
    .filter(
      (source) =>
        source.provider === "github" &&
        source.observationModes.includes("poll"),
    )
    .map((source) => source.pollIntervalMs)
    .filter((interval): interval is number => interval !== undefined);
  return intervals.length === 0
    ? DEFAULT_POLL_INTERVAL_MS
    : Math.min(...intervals);
}

function isPollDue(
  cursor: SourceCursor | undefined,
  intervalMs: number,
  now: Date,
): boolean {
  if (cursor === undefined) {
    return true;
  }
  const lastPolledAt = Date.parse(cursor.lastPolledAt);
  return (
    Number.isNaN(lastPolledAt) || now.getTime() - lastPolledAt >= intervalMs
  );
}

function sourceCursorIdentity(
  source: SourceConfig,
): Pick<SourceCursor, "sourceId" | "provider" | "repository" | "ref"> {
  return {
    sourceId: source.id,
    provider: source.provider,
    repository: source.repository,
    ref: source.ref,
  };
}

function matchingCursor(
  source: SourceConfig,
  cursor: SourceCursor | undefined,
): cursor is SourceCursor {
  return (
    cursor !== undefined &&
    cursor.provider === source.provider &&
    cursor.repository === source.repository &&
    cursor.ref === source.ref
  );
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
