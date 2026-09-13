import { EventLedger } from "./ledger.ts";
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
  IngestionResult,
  JsonObject,
  SourceProvider,
  SourceReceipt,
} from "./types.ts";
import { RecordingActionExecutor } from "./executors.ts";

const DEFAULT_LEASE_DURATION_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_MAX_OUTCOME_BYTES = 4_096;
const MAX_RECEIPT_PAYLOAD_BYTES = 32_768;
const ISO_8601_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Runtime dependencies and durable-store settings for a Conduit application.
 */
export interface ConduitApplicationOptions {
  /** SQLite filename, or `:memory:` for an isolated process. */
  readonly databasePath: string;
  /** Action implementation used for leased plans, or undefined for the recording adapter. */
  readonly executor: ActionExecutor | undefined;
  /** Injectable current-time function, or undefined for the system clock. */
  readonly now: Clock | undefined;
  /** Lease duration in milliseconds, or undefined for the bootstrap default. */
  readonly leaseDurationMs: number | undefined;
  /** Maximum attempts for failed actions, or undefined for the bootstrap default. */
  readonly maxAttempts: number | undefined;
  /** Base retry delay in milliseconds, or undefined for the bootstrap default. */
  readonly retryBaseDelayMs: number | undefined;
  /** Maximum retained outcome size in bytes, or undefined for the bootstrap default. */
  readonly maxOutcomeBytes: number | undefined;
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
    now: undefined,
    leaseDurationMs: DEFAULT_LEASE_DURATION_MS,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    retryBaseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
    maxOutcomeBytes: DEFAULT_MAX_OUTCOME_BYTES,
  };
}

/**
 * A malformed or mismatched synthetic receipt rejected before it reaches the ledger.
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
 * Portable Conduit application coordinating configuration, routing, and durable execution.
 */
export class ConduitApplication {
  private readonly config: ConduitConfig;
  private readonly ledger: EventLedger;
  private readonly executor: ActionExecutor;
  private readonly now: Clock;
  private readonly leaseDurationMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxOutcomeBytes: number;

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

    this.config = config;
    this.ledger = new EventLedger(options.databasePath);
    this.executor = options.executor ?? new RecordingActionExecutor();
    this.now = options.now ?? (() => new Date());
    this.leaseDurationMs = positiveIntegerOrDefault(
      options.leaseDurationMs,
      DEFAULT_LEASE_DURATION_MS,
      "leaseDurationMs",
    );
    this.maxAttempts = positiveIntegerOrDefault(
      options.maxAttempts,
      DEFAULT_MAX_ATTEMPTS,
      "maxAttempts",
    );
    this.retryBaseDelayMs = nonNegativeIntegerOrDefault(
      options.retryBaseDelayMs,
      DEFAULT_RETRY_BASE_DELAY_MS,
      "retryBaseDelayMs",
    );
    this.maxOutcomeBytes = positiveIntegerOrDefault(
      options.maxOutcomeBytes,
      DEFAULT_MAX_OUTCOME_BYTES,
      "maxOutcomeBytes",
    );
    if (this.maxOutcomeBytes < 128) {
      throw new RangeError("maxOutcomeBytes must be at least 128 bytes");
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
    this.validateReceipt(receipt);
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
    );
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
    try {
      executionResult = await this.executor.execute({
        planId: claim.planId,
        attemptId: claim.attemptId,
        event: claim.event,
        action: claim.action,
        input: claim.input,
        startedAt: claim.startedAt,
      });
    } catch (error) {
      executionResult = {
        status: "failed",
        summary: errorMessage(error),
        evidence: undefined,
        externalId: undefined,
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

  private validateReceipt(receipt: SourceReceipt): void {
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
      if (!source.observationModes.includes("synthetic")) {
        issues.push(
          `source '${source.id}' does not allow synthetic observations`,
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
  if (value === "synthetic") {
    return value;
  }
  issues.push("provider must be 'synthetic' in bootstrap phase");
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

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidDateString(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const match = ISO_8601_TIMESTAMP.exec(value);
  if (match === null) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }

  const zone = match[7];
  if (zone === undefined) {
    return false;
  }
  if (zone !== "Z") {
    const offsetHours = Number(zone.slice(1, 3));
    const offsetMinutes = Number(zone.slice(4, 6));
    if (offsetHours > 23 || offsetMinutes > 59) {
      return false;
    }
  }

  return !Number.isNaN(Date.parse(value));
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leapYear ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
