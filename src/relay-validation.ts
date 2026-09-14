import type { GitHubCheckConclusion, GitHubCheckStatus } from "./types.ts";
import { isValidIsoTimestamp } from "./time.ts";
import {
  MAX_DELIVERY_ID_BYTES,
  MAX_EVENT_ACTION_BYTES,
  MAX_REF_BYTES,
  MAX_REPOSITORY_BYTES,
  MAX_SHA_BYTES,
  MAX_CURSOR_BYTES,
  SUPPORTED_EVENTS,
  type GitHubWebhookEventType,
  type RelayCheckObservation,
  type RelayMailboxBatch,
  type RelayMailboxPartition,
  type RelayReceipt,
  type RelayReceiptDraft,
} from "./relay-contract.ts";

/** Internal validation failure used to map one policy to each public seam. */
export class RelayValidationError extends Error {
  /** Stable validation category used by cursor and value callers. */
  readonly kind: "invalid-cursor" | "invalid-limit" | "invalid-value";

  /** Create a validation failure without retaining untrusted input. */
  constructor(
    kind:
      | "invalid-cursor"
      | "invalid-limit"
      | "invalid-value" = "invalid-value",
  ) {
    super(kind);
    this.name = "RelayValidationError";
    this.kind = kind;
  }
}

/** Return a record view for JSON objects, rejecting arrays and primitive values. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

/** Check whether a GitHub event kind belongs to the relay's supported set. */
export function isSupportedEvent(
  value: unknown,
): value is GitHubWebhookEventType {
  return (
    typeof value === "string" &&
    SUPPORTED_EVENTS.has(value as GitHubWebhookEventType)
  );
}

/** Validate a bounded text value using Web-standard UTF-8 byte counting. */
export function boundedText(
  value: unknown,
  maxBytes: number,
): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }
  if (new TextEncoder().encode(value).byteLength > maxBytes) {
    throw new RelayValidationError();
  }
  for (const character of value) {
    if (character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f) {
      throw new RelayValidationError();
    }
  }
  return value;
}

/** Validate an optional text field while distinguishing omission from malformed input. */
export function optionalText(
  value: unknown,
  maxBytes: number,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const text = boundedText(value, maxBytes);
  if (text === undefined) {
    throw new RelayValidationError();
  }
  return text;
}

/** Validate a supported GitHub check lifecycle status. */
export function checkStatus(value: unknown): GitHubCheckStatus {
  if (
    value !== "queued" &&
    value !== "in_progress" &&
    value !== "pending" &&
    value !== "completed"
  ) {
    throw new RelayValidationError();
  }
  return value;
}

/** Validate a GitHub check conclusion against its lifecycle status. */
export function checkConclusion(
  value: unknown,
  status: GitHubCheckStatus,
): GitHubCheckConclusion | undefined {
  const conclusion = value === null || value === undefined ? undefined : value;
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
    throw new RelayValidationError();
  }
  if (status === "completed" && conclusion === undefined) {
    throw new RelayValidationError();
  }
  if (status !== "completed" && conclusion !== undefined) {
    throw new RelayValidationError();
  }
  return conclusion;
}

/** Decode one optional check envelope using the shared check policy. */
export function parseRelayCheckObservation(
  value: unknown,
  nameRequired: boolean,
): RelayCheckObservation | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const record = asRecord(value);
  if (record === undefined) {
    throw new RelayValidationError();
  }
  const name = optionalText(record.name, MAX_EVENT_ACTION_BYTES);
  if (nameRequired && name === undefined) {
    throw new RelayValidationError();
  }
  const status = checkStatus(record.status);
  const conclusion = checkConclusion(record.conclusion, status);
  return { name, status, conclusion };
}

/** Walk a JSON object path without exposing the containing webhook document. */
export function nestedValue(
  record: Record<string, unknown>,
  path: readonly string[],
): unknown {
  let current: unknown = record;
  for (const key of path) {
    const next = asRecord(current)?.[key];
    if (next === undefined) {
      return undefined;
    }
    current = next;
  }
  return current;
}

/** Select and validate the first provider timestamp, or use a bounded fallback. */
export function eventTimestamp(
  values: readonly unknown[],
  fallback: string,
): string {
  for (const value of values) {
    if (value === undefined || value === null) {
      continue;
    }
    const timestamp = boundedText(value, MAX_EVENT_ACTION_BYTES);
    if (timestamp === undefined || !isValidIsoTimestamp(timestamp)) {
      throw new RelayValidationError();
    }
    return timestamp;
  }
  return fallback;
}

/** Convert a valid Date to its canonical ISO representation. */
export function validDate(date: Date, name: string): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new RangeError(`${name} must be a valid Date`);
  }
  return date.toISOString();
}

/** Validate the normalized draft shared by webhook acceptance and mailbox persistence. */
export function validateReceiptDraft(draft: RelayReceiptDraft): void {
  try {
    if (draft.provider !== "github" || !isSupportedEvent(draft.eventType)) {
      throw new RelayValidationError();
    }
    if (
      boundedText(draft.deliveryId, MAX_DELIVERY_ID_BYTES) === undefined ||
      boundedText(draft.repository, MAX_REPOSITORY_BYTES) === undefined ||
      boundedText(draft.ref, MAX_REF_BYTES) === undefined
    ) {
      throw new RelayValidationError();
    }
    const sha = boundedText(draft.sha, MAX_SHA_BYTES);
    if (sha === undefined || sha.includes("/")) {
      throw new RelayValidationError();
    }
    if (!isValidIsoTimestamp(draft.observedAt)) {
      throw new RelayValidationError();
    }
    if (
      draft.eventType !== "push" &&
      (draft.action === undefined ||
        boundedText(draft.action, MAX_EVENT_ACTION_BYTES) === undefined)
    ) {
      throw new RelayValidationError();
    }
    if (
      draft.eventType === "push" &&
      draft.action !== undefined &&
      boundedText(draft.action, MAX_EVENT_ACTION_BYTES) === undefined
    ) {
      throw new RelayValidationError();
    }
    if ((draft.eventType === "push") !== (draft.check === undefined)) {
      throw new RelayValidationError();
    }
    if (draft.check !== undefined) {
      if (
        draft.check.name !== undefined &&
        boundedText(draft.check.name, MAX_EVENT_ACTION_BYTES) === undefined
      ) {
        throw new RelayValidationError();
      }
      checkStatus(draft.check.status);
      checkConclusion(draft.check.conclusion, draft.check.status);
      if (draft.eventType === "check_run" && draft.check.name === undefined) {
        throw new RelayValidationError();
      }
    }
  } catch (error) {
    if (error instanceof RelayValidationError) {
      throw error;
    }
    throw new RelayValidationError();
  }
}

/** Decode a stored or transported receipt with one shared shape and validation policy. */
export function decodeRelayReceipt(value: unknown): RelayReceipt {
  try {
    const record = asRecord(value);
    if (
      record === undefined ||
      record.provider !== "github" ||
      !isSupportedEvent(record.eventType) ||
      record.state !== "not-green"
    ) {
      throw new RelayValidationError();
    }
    const deliveryId = boundedText(record.deliveryId, MAX_DELIVERY_ID_BYTES);
    const receiptId = boundedText(record.receiptId, MAX_DELIVERY_ID_BYTES + 32);
    const repository = boundedText(record.repository, MAX_REPOSITORY_BYTES);
    const ref = boundedText(record.ref, MAX_REF_BYTES);
    const sha = boundedText(record.sha, MAX_SHA_BYTES);
    const observedAt = boundedText(record.observedAt, MAX_EVENT_ACTION_BYTES);
    const receivedAt = boundedText(record.receivedAt, MAX_EVENT_ACTION_BYTES);
    const sequence = record.sequence;
    if (
      deliveryId === undefined ||
      receiptId === undefined ||
      repository === undefined ||
      ref === undefined ||
      sha === undefined ||
      sha.includes("/") ||
      observedAt === undefined ||
      receivedAt === undefined ||
      receiptId !== `github-webhook:${deliveryId}` ||
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1 ||
      !isValidIsoTimestamp(observedAt) ||
      !isValidIsoTimestamp(receivedAt)
    ) {
      throw new RelayValidationError();
    }
    const eventType = record.eventType;
    const action = optionalText(record.action, MAX_EVENT_ACTION_BYTES);
    const check = parseRelayCheckObservation(
      record.check,
      eventType === "check_run",
    );
    const receipt: RelayReceipt = {
      provider: "github",
      deliveryId,
      receiptId,
      eventType,
      action,
      repository,
      ref,
      sha,
      state: "not-green",
      observedAt,
      receivedAt,
      sequence,
      check,
    };
    validateReceiptDraft(receipt);
    return receipt;
  } catch (error) {
    if (error instanceof RelayValidationError) {
      throw error;
    }
    throw new RelayValidationError();
  }
}

/** Decode and validate one mailbox page before a caller can advance its cursor. */
export function decodeRelayMailboxBatch(
  value: unknown,
  expectedCursor: string | undefined = undefined,
): RelayMailboxBatch {
  const record = asRecord(value);
  if (
    record === undefined ||
    typeof record.cursor !== "string" ||
    typeof record.nextCursor !== "string" ||
    typeof record.hasMore !== "boolean" ||
    !Array.isArray(record.receipts)
  ) {
    throw new RelayValidationError();
  }
  let cursor: number;
  let nextCursor: number;
  try {
    cursor = parseCursorValue(record.cursor);
    nextCursor = parseCursorValue(record.nextCursor);
    if (
      expectedCursor !== undefined &&
      cursor !== parseCursorValue(expectedCursor)
    ) {
      throw new RelayValidationError();
    }
  } catch {
    throw new RelayValidationError();
  }
  const receipts = record.receipts.map((receipt) =>
    decodeRelayReceipt(receipt),
  );
  let previousSequence = cursor;
  for (const receipt of receipts) {
    if (receipt.sequence <= previousSequence) {
      throw new RelayValidationError();
    }
    previousSequence = receipt.sequence;
  }
  const lastReceipt = receipts[receipts.length - 1];
  if (lastReceipt === undefined) {
    if (nextCursor !== cursor || record.hasMore) {
      throw new RelayValidationError();
    }
  } else if (nextCursor !== lastReceipt.sequence || nextCursor <= cursor) {
    throw new RelayValidationError();
  }
  return {
    cursor: String(cursor),
    nextCursor: String(nextCursor),
    hasMore: record.hasMore,
    receipts,
  };
}

/** Parse one decimal cursor without coupling the policy to an HTTP or mailbox error class. */
export function parseCursorValue(value: string | undefined): number {
  if (
    value === undefined ||
    value.length === 0 ||
    value.length > MAX_CURSOR_BYTES ||
    !/^\d+$/.test(value)
  ) {
    if (value === undefined) {
      return 0;
    }
    throw new RelayValidationError("invalid-cursor");
  }
  const cursor = Number(value);
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw new RelayValidationError("invalid-cursor");
  }
  return cursor;
}

/** Validate and canonicalize one mailbox partition identity. */
export function validatePartition(
  partition: RelayMailboxPartition,
): RelayMailboxPartition {
  if (
    boundedText(partition.repository, MAX_REPOSITORY_BYTES) === undefined ||
    boundedText(partition.ref, MAX_REF_BYTES) === undefined
  ) {
    throw new RelayValidationError();
  }
  return partition;
}
