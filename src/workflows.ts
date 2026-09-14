import type {
  ActionExternalEffect,
  SourcePollErrorKind,
  WorkflowDispatchResponse,
  WorkflowLookupResponse,
  WorkflowReconciliationResponse,
} from "./types.ts";

const MAX_ERROR_MESSAGE_BYTES = 512;

/**
 * Failure categories produced by a workflow mutation boundary.
 */
export type WorkflowErrorKind = SourcePollErrorKind | "workflow-not-found";

/**
 * Error raised by an injected workflow provider with a stable classification.
 *
 * The external-effect classification tells the action executor whether a request can be retried
 * directly or must be reconciled before another mutation is sent.
 */
export class WorkflowProviderError extends Error {
  /** Stable workflow-provider failure category. */
  readonly kind: WorkflowErrorKind;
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
    kind: WorkflowErrorKind,
    message: string,
    externalEffect: ActionExternalEffect | number | undefined = undefined,
    statusCode: number | undefined = undefined,
  ) {
    super(boundMessage(message));
    this.name = "WorkflowProviderError";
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
 * Error raised by an injected GitHub workflow provider.
 *
 * This named subclass preserves the ticket 03 API while sharing the provider-neutral workflow
 * error contract.
 */
export class GitHubWorkflowProviderError extends WorkflowProviderError {
  /**
   * Create a classified GitHub workflow-provider error.
   *
   * @param kind Stable workflow failure category.
   * @param message Provider failure detail.
   * @param externalEffect Effect classification, or an HTTP status for compatibility.
   * @param statusCode HTTP status, when available.
   */
  constructor(
    kind: WorkflowErrorKind,
    message: string,
    externalEffect: ActionExternalEffect | number | undefined = undefined,
    statusCode: number | undefined = undefined,
  ) {
    super(kind, message, externalEffect, statusCode);
    this.name = "GitHubWorkflowProviderError";
  }
}

/**
 * Error raised by an injected Forgejo workflow provider.
 *
 * The error preserves the provider-neutral effect classification while giving callers a Forgejo-
 * specific type for adapter and contract-test boundaries.
 */
export class ForgejoWorkflowProviderError extends WorkflowProviderError {
  /**
   * Create a classified Forgejo workflow-provider error.
   *
   * @param kind Stable workflow failure category.
   * @param message Provider failure detail.
   * @param externalEffect Effect classification, or an HTTP status for compatibility.
   * @param statusCode HTTP status, when available.
   */
  constructor(
    kind: WorkflowErrorKind,
    message: string,
    externalEffect: ActionExternalEffect | number | undefined = undefined,
    statusCode: number | undefined = undefined,
  ) {
    super(kind, message, externalEffect, statusCode);
    this.name = "ForgejoWorkflowProviderError";
  }
}

/**
 * Validate a provider response describing workflow discovery.
 *
 * @param value Unknown value returned by an injected workflow provider.
 * @returns A normalized workflow lookup response.
 * @throws WorkflowProviderError when the response is malformed.
 */
export function parseWorkflowLookupResponse(
  value: unknown,
): WorkflowLookupResponse {
  if (!isRecord(value) || typeof value.exists !== "boolean") {
    throw invalidWorkflowResponse(
      "workflow lookup response.exists must be a boolean",
    );
  }
  return { exists: value.exists };
}

/**
 * Validate a provider response describing a workflow dispatch.
 *
 * @param value Unknown value returned by an injected workflow provider.
 * @returns A bounded dispatch response.
 * @throws WorkflowProviderError when the response is malformed.
 */
export function parseWorkflowDispatchResponse(
  value: unknown,
): WorkflowDispatchResponse {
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
 * Validate a provider response describing reconciliation of a workflow dispatch.
 *
 * @param value Unknown value returned by an injected workflow provider.
 * @returns A bounded reconciliation response.
 * @throws WorkflowProviderError when the response is malformed.
 */
export function parseWorkflowReconciliationResponse(
  value: unknown,
): WorkflowReconciliationResponse {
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
export function classifyWorkflowProviderError(error: unknown): {
  readonly kind: WorkflowErrorKind;
  readonly externalEffect: ActionExternalEffect;
  readonly statusCode: number | undefined;
} {
  if (error instanceof WorkflowProviderError) {
    return {
      kind: error.kind,
      externalEffect: error.externalEffect,
      statusCode: error.statusCode,
    };
  }

  // GitHubProviderError is also used by the legacy GitHub adapter for provider failures. Keep
  // this structural compatibility here so the generic executor can safely consume either error
  // boundary without importing provider-specific source code.
  if (isWorkflowErrorKind(error)) {
    return {
      kind: error.kind,
      externalEffect: workflowErrorEffect(error.kind),
      statusCode: readStatusCode(error),
    };
  }

  return {
    kind: "unknown",
    externalEffect: "unknown",
    statusCode: readStatusCode(error),
  };
}

function workflowErrorEffect(kind: WorkflowErrorKind): ActionExternalEffect {
  return kind === "authentication" ||
    kind === "forbidden" ||
    kind === "not-found" ||
    kind === "workflow-not-found"
    ? "not-sent"
    : "unknown";
}

function invalidWorkflowResponse(message: string): WorkflowProviderError {
  return new WorkflowProviderError("invalid-response", message, "unknown");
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
    throw invalidWorkflowResponse(
      `${path} must be undefined or a non-empty string`,
    );
  }
  return string;
}

function boundedString(value: unknown, _path: string): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }
  if (byteLength(value) > MAX_ERROR_MESSAGE_BYTES) {
    throw invalidWorkflowResponse(
      `${_path} exceeds ${MAX_ERROR_MESSAGE_BYTES} bytes`,
    );
  }
  return value;
}

function isWorkflowErrorKind(
  error: unknown,
): error is { readonly kind: WorkflowErrorKind } {
  if (!isRecord(error)) {
    return false;
  }
  return (
    error.kind === "authentication" ||
    error.kind === "forbidden" ||
    error.kind === "not-found" ||
    error.kind === "rate-limited" ||
    error.kind === "unavailable" ||
    error.kind === "invalid-response" ||
    error.kind === "unknown" ||
    error.kind === "workflow-not-found"
  );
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
