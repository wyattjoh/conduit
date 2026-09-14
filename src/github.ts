import type {
  ActionExternalEffect,
  EventState,
  GitHubCheckRun,
  GitHubPollResponse,
  GitHubWorkflowDispatchResponse,
  GitHubWorkflowLookupResponse,
  GitHubWorkflowReconciliationResponse,
  SourcePollError,
  SourcePollErrorKind,
} from "./types.ts";

const MAX_ERROR_MESSAGE_BYTES = 512;
const MAX_REQUIRED_CHECKS = 256;
const MAX_CHECK_RUNS = 1_024;

/**
 * Failure categories produced by the GitHub workflow mutation boundary.
 */
export type GitHubWorkflowErrorKind =
  | SourcePollErrorKind
  | "workflow-not-found";

/**
 * Error raised by an injected GitHub source provider with a stable classification.
 */
export class GitHubProviderError extends Error {
  /** Stable provider failure category. */
  readonly kind: SourcePollErrorKind;
  /** HTTP status associated with the failure, when available. */
  readonly statusCode: number | undefined;

  /**
   * Create a classified GitHub provider error.
   *
   * @param kind Stable failure category.
   * @param message Provider failure detail.
   * @param statusCode HTTP status, when available.
   */
  constructor(
    kind: SourcePollErrorKind,
    message: string,
    statusCode: number | undefined = undefined,
  ) {
    super(boundMessage(message));
    this.name = "GitHubProviderError";
    this.kind = kind;
    this.statusCode = statusCode;
  }
}

/**
 * Error raised by an injected GitHub workflow provider.
 *
 * The external-effect classification tells the action executor whether it may retry directly or
 * must reconcile provider state first.
 */
export class GitHubWorkflowProviderError extends Error {
  /** Stable workflow-provider failure category. */
  readonly kind: GitHubWorkflowErrorKind;
  /** Provider-side effect classification for the failed request. */
  readonly externalEffect: ActionExternalEffect;
  /** HTTP status associated with the failure, when available. */
  readonly statusCode: number | undefined;

  /**
   * Create a classified workflow-provider error.
   *
   * @param kind Stable workflow failure category.
   * @param message Provider failure detail, which will not be persisted by Conduit.
   * @param externalEffect Effect classification, or an HTTP status for compatibility.
   * @param statusCode HTTP status, when available.
   */
  constructor(
    kind: GitHubWorkflowErrorKind,
    message: string,
    externalEffect: ActionExternalEffect | number | undefined = undefined,
    statusCode: number | undefined = undefined,
  ) {
    super(boundMessage(message));
    this.name = "GitHubWorkflowProviderError";
    this.kind = kind;
    if (typeof externalEffect === "number") {
      this.externalEffect = workflowErrorEffect(kind);
      this.statusCode = externalEffect;
    } else {
      this.externalEffect = externalEffect ?? workflowErrorEffect(kind);
      this.statusCode = statusCode;
    }
  }
}

/**
 * Validate a provider response describing GitHub workflow discovery.
 *
 * @param value Unknown value returned by an injected workflow provider.
 * @returns A normalized workflow lookup response.
 * @throws GitHubWorkflowProviderError when the response is malformed.
 */
export function parseGitHubWorkflowLookupResponse(
  value: unknown,
): GitHubWorkflowLookupResponse {
  if (!isRecord(value) || typeof value.exists !== "boolean") {
    throw invalidWorkflowResponse(
      "workflow lookup response.exists must be a boolean",
    );
  }
  return { exists: value.exists };
}

/**
 * Validate a provider response describing a GitHub workflow dispatch.
 *
 * @param value Unknown value returned by an injected workflow provider.
 * @returns A bounded dispatch response.
 * @throws GitHubWorkflowProviderError when the response is malformed.
 */
export function parseGitHubWorkflowDispatchResponse(
  value: unknown,
): GitHubWorkflowDispatchResponse {
  if (!isRecord(value)) {
    throw invalidWorkflowResponse("dispatch response must be an object");
  }
  const effect = value.effect;
  if (effect !== "not-sent" && effect !== "sent" && effect !== "unknown") {
    throw invalidWorkflowResponse(
      "dispatch response.effect must be 'not-sent', 'sent', or 'unknown'",
    );
  }
  const externalId = optionalBoundedString(
    value.externalId,
    "dispatch response.externalId",
  );
  if (
    effect === "sent" &&
    value.externalId !== undefined &&
    externalId === undefined
  ) {
    throw invalidWorkflowResponse(
      "dispatch response.externalId must be undefined or a non-empty string",
    );
  }
  return { effect, externalId };
}

/**
 * Validate a provider response describing reconciliation of a GitHub workflow dispatch.
 *
 * @param value Unknown value returned by an injected workflow provider.
 * @returns A bounded reconciliation response.
 * @throws GitHubWorkflowProviderError when the response is malformed.
 */
export function parseGitHubWorkflowReconciliationResponse(
  value: unknown,
): GitHubWorkflowReconciliationResponse {
  if (!isRecord(value)) {
    throw invalidWorkflowResponse("reconciliation response must be an object");
  }
  const status = value.status;
  if (status !== "found" && status !== "not-found" && status !== "unknown") {
    throw invalidWorkflowResponse(
      "reconciliation response.status must be 'found', 'not-found', or 'unknown'",
    );
  }
  const externalId = optionalBoundedString(
    value.externalId,
    "reconciliation response.externalId",
  );
  return { status, externalId };
}

/**
 * Classify a workflow-provider exception without retaining provider message content.
 *
 * @param error Exception raised by a workflow provider.
 * @returns A stable external-effect classification and failure category.
 */
export function classifyGitHubWorkflowProviderError(error: unknown): {
  readonly kind: GitHubWorkflowErrorKind;
  readonly externalEffect: ActionExternalEffect;
  readonly statusCode: number | undefined;
} {
  if (error instanceof GitHubWorkflowProviderError) {
    return {
      kind: error.kind,
      externalEffect: error.externalEffect,
      statusCode: error.statusCode,
    };
  }
  if (error instanceof GitHubProviderError) {
    return {
      kind: error.kind,
      externalEffect: workflowErrorEffect(error.kind),
      statusCode: error.statusCode,
    };
  }
  return {
    kind: "unknown",
    externalEffect: "unknown",
    statusCode: readStatusCode(error),
  };
}

/**
 * Evaluate whether every required check succeeded for the exact revision.
 *
 * A successful check belonging to another SHA never satisfies this policy. Conflicting runs for
 * the same required check and SHA fail closed; providers should normalize reruns to one
 * authoritative run. An empty required check policy is considered green because the repository
 * has no required checks blocking the branch revision.
 *
 * @param sha Exact branch revision being evaluated.
 * @param requiredChecks Required check names from the repository policy.
 * @param checkRuns Normalized check runs returned by the provider.
 * @returns Green when every required check completed successfully for the exact SHA.
 */
export function isGitHubRevisionGreen(
  sha: string,
  requiredChecks: readonly string[],
  checkRuns: readonly GitHubCheckRun[],
): boolean {
  return requiredChecks.every((requiredCheck) => {
    const matchingRuns = checkRuns.filter(
      (checkRun) => checkRun.name === requiredCheck && checkRun.sha === sha,
    );
    if (matchingRuns.length !== 1) {
      return false;
    }
    const [matchingRun] = matchingRuns;
    return (
      matchingRun?.status === "completed" &&
      matchingRun.conclusion === "success"
    );
  });
}

/**
 * Evaluate the promotion state for one exact GitHub revision.
 *
 * @param sha Exact branch revision being evaluated.
 * @param requiredChecks Required check names from the repository policy.
 * @param checkRuns Normalized check runs returned by the provider.
 * @returns The canonical green or not-green event state.
 */
export function githubRevisionState(
  sha: string,
  requiredChecks: readonly string[],
  checkRuns: readonly GitHubCheckRun[],
): EventState {
  return isGitHubRevisionGreen(sha, requiredChecks, checkRuns)
    ? "green"
    : "not-green";
}

/**
 * Validate and normalize a provider response before it reaches the durable ledger.
 *
 * @param value Unknown value returned by an injected provider.
 * @returns A bounded normalized GitHub poll response.
 * @throws GitHubProviderError when the response shape is unsafe or unsupported.
 */
export function parseGitHubPollResponse(value: unknown): GitHubPollResponse {
  if (!isRecord(value)) {
    throw invalidResponse("response must be an object");
  }

  const status = value.status;
  if (status !== "changed" && status !== "not-modified") {
    throw invalidResponse(
      "response.status must be 'changed' or 'not-modified'",
    );
  }

  const sha = optionalBoundedString(value.sha, "response.sha");
  if (status === "changed" && (sha === undefined || sha.includes("/"))) {
    throw invalidResponse(
      "response.sha must be a non-empty revision without '/' when changed",
    );
  }

  const requiredChecks = parseRequiredChecks(value.requiredChecks);
  const checkRuns = parseCheckRuns(value.checkRuns);
  const etag = optionalBoundedString(value.etag, "response.etag");
  const lastModified = optionalBoundedString(
    value.lastModified,
    "response.lastModified",
  );
  const providerCursor = optionalBoundedString(
    value.providerCursor,
    "response.providerCursor",
  );
  const observedAt = optionalBoundedString(
    value.observedAt,
    "response.observedAt",
  );
  const deliveryId = optionalBoundedString(
    value.deliveryId,
    "response.deliveryId",
  );

  return {
    status,
    sha,
    requiredChecks,
    checkRuns,
    etag,
    lastModified,
    providerCursor,
    observedAt,
    deliveryId,
  };
}

/**
 * Convert a provider exception into bounded source-health evidence.
 *
 * @param error Exception raised by the provider boundary.
 * @param occurredAt Timestamp assigned to the failed poll.
 * @returns A stable, bounded, retry-aware source-poll error.
 */
export function classifyGitHubProviderError(
  error: unknown,
  occurredAt: string,
): SourcePollError {
  if (error instanceof GitHubProviderError) {
    return {
      kind: error.kind,
      message: safeErrorMessage(error.kind, error.statusCode),
      retryable: isRetryable(error.kind),
      statusCode: error.statusCode,
      occurredAt,
    };
  }

  const statusCode = readStatusCode(error);
  const kind = kindFromStatusCode(statusCode);
  return {
    kind,
    message: safeErrorMessage(kind, statusCode),
    retryable: isRetryable(kind),
    statusCode,
    occurredAt,
  };
}

function parseRequiredChecks(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_REQUIRED_CHECKS) {
    throw invalidResponse(
      `response.requiredChecks must be an array of at most ${MAX_REQUIRED_CHECKS} names`,
    );
  }

  const checks: string[] = [];
  for (const [index, entry] of value.entries()) {
    const check = boundedString(entry, `response.requiredChecks[${index}]`);
    if (check === undefined) {
      throw invalidResponse(
        `response.requiredChecks[${index}] must be a non-empty string`,
      );
    }
    if (checks.includes(check)) {
      throw invalidResponse(
        `response.requiredChecks contains duplicate check '${check}'`,
      );
    }
    checks.push(check);
  }
  return checks;
}

function parseCheckRuns(value: unknown): GitHubCheckRun[] {
  if (!Array.isArray(value) || value.length > MAX_CHECK_RUNS) {
    throw invalidResponse(
      `response.checkRuns must be an array of at most ${MAX_CHECK_RUNS} runs`,
    );
  }

  const checkRuns: GitHubCheckRun[] = [];
  for (const [index, entry] of value.entries()) {
    if (!isRecord(entry)) {
      throw invalidResponse(`response.checkRuns[${index}] must be an object`);
    }
    const name = boundedString(entry.name, `response.checkRuns[${index}].name`);
    const sha = boundedString(entry.sha, `response.checkRuns[${index}].sha`);
    if (name === undefined || sha === undefined || sha.includes("/")) {
      throw invalidResponse(
        `response.checkRuns[${index}] requires non-empty name and SHA values`,
      );
    }

    const status = entry.status;
    if (
      status !== "queued" &&
      status !== "in_progress" &&
      status !== "pending" &&
      status !== "completed"
    ) {
      throw invalidResponse(
        `response.checkRuns[${index}].status is unsupported`,
      );
    }

    const conclusion = entry.conclusion === null ? undefined : entry.conclusion;
    if (
      conclusion !== undefined &&
      conclusion !== "success" &&
      conclusion !== "failure" &&
      conclusion !== "neutral" &&
      conclusion !== "cancelled" &&
      conclusion !== "skipped" &&
      conclusion !== "timed_out" &&
      conclusion !== "action_required" &&
      conclusion !== "stale" &&
      conclusion !== "startup_failure" &&
      conclusion !== "unknown"
    ) {
      throw invalidResponse(
        `response.checkRuns[${index}].conclusion is unsupported`,
      );
    }
    if (status !== "completed" && conclusion !== undefined) {
      throw invalidResponse(
        `response.checkRuns[${index}].conclusion must be undefined while active`,
      );
    }
    if (status === "completed" && conclusion === undefined) {
      throw invalidResponse(
        `response.checkRuns[${index}].conclusion is required when completed`,
      );
    }

    checkRuns.push({ name, sha, status, conclusion });
  }
  return checkRuns;
}

function optionalBoundedString(
  value: unknown,
  path: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const string = boundedString(value, path);
  if (string === undefined) {
    throw invalidResponse(`${path} must be undefined or a non-empty string`);
  }
  return string;
}

function boundedString(value: unknown, _path: string): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }
  if (byteLength(value) > MAX_ERROR_MESSAGE_BYTES) {
    throw invalidResponse(`${_path} exceeds ${MAX_ERROR_MESSAGE_BYTES} bytes`);
  }
  return value;
}

function invalidResponse(message: string): GitHubProviderError {
  return new GitHubProviderError("invalid-response", message);
}

function workflowErrorEffect(
  kind: GitHubWorkflowErrorKind,
): ActionExternalEffect {
  return kind === "authentication" ||
    kind === "forbidden" ||
    kind === "not-found" ||
    kind === "workflow-not-found"
    ? "not-sent"
    : "unknown";
}

function invalidWorkflowResponse(message: string): GitHubWorkflowProviderError {
  return new GitHubWorkflowProviderError(
    "invalid-response",
    message,
    "unknown",
  );
}

function isRetryable(kind: SourcePollErrorKind): boolean {
  return (
    kind === "rate-limited" || kind === "unavailable" || kind === "unknown"
  );
}

function safeErrorMessage(
  kind: SourcePollErrorKind,
  statusCode: number | undefined,
): string {
  const suffix = statusCode === undefined ? "" : ` (HTTP ${statusCode})`;
  return `GitHub provider ${kind} failure${suffix}`;
}

function kindFromStatusCode(
  statusCode: number | undefined,
): SourcePollErrorKind {
  if (statusCode === 401) {
    return "authentication";
  }
  if (statusCode === 403) {
    return "forbidden";
  }
  if (statusCode === 404) {
    return "not-found";
  }
  if (statusCode === 408 || statusCode === 429) {
    return statusCode === 429 ? "rate-limited" : "unavailable";
  }
  if (statusCode !== undefined && statusCode >= 500) {
    return "unavailable";
  }
  return "unknown";
}

function readStatusCode(error: unknown): number | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  const statusCode = error.statusCode ?? error.status;
  return typeof statusCode === "number" && Number.isSafeInteger(statusCode)
    ? statusCode
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundMessage(message: string): string {
  if (byteLength(message) <= MAX_ERROR_MESSAGE_BYTES) {
    return message;
  }
  let bounded = "";
  for (const character of message) {
    if (byteLength(bounded + character) > MAX_ERROR_MESSAGE_BYTES) {
      break;
    }
    bounded += character;
  }
  return bounded;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}
