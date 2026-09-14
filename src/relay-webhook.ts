import type {
  Clock,
  GitHubCheckConclusion,
  GitHubCheckStatus,
  JsonObject,
  SourceReceipt,
} from "./types.ts";
import {
  DEFAULT_RELAY_BODY_MAX_BYTES,
  GITHUB_WEBHOOK_PATH,
  MAX_ACKNOWLEDGE_BODY_BYTES,
  MAX_DELIVERY_ID_BYTES,
  MAX_EVENT_ACTION_BYTES,
  MAX_REF_BYTES,
  MAX_REPOSITORY_BYTES,
  MAX_SHA_BYTES,
  RELAY_ACKNOWLEDGE_PATH,
  RELAY_MAILBOX_PATH,
  SIGNATURE_PATTERN,
  type RelayMailboxPartition,
  type RelayReceipt,
  type RelayReceiptDraft,
} from "./relay-contract.ts";
import { type DurableMailbox, RelayMailboxError } from "./relay-mailbox.ts";
import {
  asRecord,
  boundedText as validateBoundedText,
  checkConclusion as validateCheckConclusion,
  checkStatus as validateCheckStatus,
  eventTimestamp as validateEventTimestamp,
  isSupportedEvent,
  nestedValue,
  optionalText as validateOptionalText,
  validDate,
} from "./relay-validation.ts";

type RelayRequestErrorKind =
  | "invalid-webhook"
  | "unsupported-event"
  | "body-too-large";

class RelayRequestError extends Error {
  readonly kind: RelayRequestErrorKind;

  constructor(kind: RelayRequestErrorKind) {
    super(kind);
    this.name = "RelayRequestError";
    this.kind = kind;
  }
}

/**
 * A header lookup seam accepted by webhook normalization and request tests.
 */
export interface RelayHeaders {
  /** Return one case-insensitive header value, or null when absent. */
  get(name: string): string | null;
}

/**
 * Verify a GitHub `X-Hub-Signature-256` value against the raw request bytes.
 *
 * The secret is consumed only by the cryptographic operation and is never returned or persisted.
 */
export async function verifyGitHubWebhookSignature(
  body: Uint8Array,
  signature: string | null | undefined,
  secret: string,
): Promise<boolean> {
  if (secret.length === 0 || signature === null || signature === undefined) {
    return false;
  }
  const match = SIGNATURE_PATTERN.exec(signature);
  if (match === null || match[1] === undefined) {
    return false;
  }

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const digest = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, body as unknown as BufferSource),
    );
    const expected = hexToBytes(match[1]);
    return constantTimeEqual(digest, expected);
  } catch {
    return false;
  }
}

/**
 * Normalize a verified GitHub webhook body without retaining its raw JSON or headers.
 *
 * Only push, check-run, and check-suite envelopes are accepted. The resulting state is always
 * `not-green`: required-check policy belongs to Conduit's existing source/polling seam.
 */
export function normalizeGitHubWebhook(
  body: Uint8Array | ArrayBuffer | string,
  headers: RelayHeaders,
  receivedAt: Date,
): RelayReceiptDraft {
  const acceptedAt = validDate(receivedAt, "receivedAt");
  const bytes =
    typeof body === "string"
      ? new TextEncoder().encode(body)
      : body instanceof ArrayBuffer
        ? new Uint8Array(body)
        : body;
  let document: unknown;
  try {
    document = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    throw new RelayRequestError("invalid-webhook");
  }
  const record = asRecord(document);
  if (record === undefined) {
    throw new RelayRequestError("invalid-webhook");
  }

  const deliveryId = requiredHeader(
    headers,
    "x-github-delivery",
    MAX_DELIVERY_ID_BYTES,
  );
  const eventHeader = requiredHeader(
    headers,
    "x-github-event",
    MAX_EVENT_ACTION_BYTES,
  );
  if (!isSupportedEvent(eventHeader)) {
    throw new RelayRequestError("unsupported-event");
  }

  if (eventHeader === "push") {
    const repository = requiredText(
      nestedValue(record, ["repository", "full_name"]),
      MAX_REPOSITORY_BYTES,
    );
    const ref = requiredText(record.ref, MAX_REF_BYTES);
    const sha = revisionText(record.after);
    const observedAt = eventTimestamp(
      [
        nestedValue(record, ["head_commit", "timestamp"]),
        nestedValue(record, ["repository", "pushed_at"]),
      ],
      acceptedAt,
    );
    return {
      provider: "github",
      deliveryId,
      eventType: eventHeader,
      action: optionalText(record.action, MAX_EVENT_ACTION_BYTES),
      repository,
      ref,
      sha,
      observedAt,
      check: undefined,
    };
  }

  const action = requiredText(record.action, MAX_EVENT_ACTION_BYTES);
  const checkRecord = asRecord(record[eventHeader]);
  if (checkRecord === undefined) {
    throw new RelayRequestError("invalid-webhook");
  }
  const repository = requiredText(
    nestedValue(record, ["repository", "full_name"]),
    MAX_REPOSITORY_BYTES,
  );
  const sha = revisionText(checkRecord.head_sha);
  const branch = requiredText(
    nestedValue(checkRecord, ["check_suite", "head_branch"]) ??
      checkRecord.head_branch,
    MAX_REF_BYTES,
  );
  const status = checkStatus(checkRecord.status);
  const conclusion = checkConclusion(checkRecord.conclusion, status);
  const observedAt = eventTimestamp(
    eventHeader === "check_run"
      ? [checkRecord.completed_at, checkRecord.updated_at]
      : [checkRecord.updated_at],
    acceptedAt,
  );
  const checkName =
    eventHeader === "check_run"
      ? requiredText(checkRecord.name, MAX_EVENT_ACTION_BYTES)
      : undefined;

  return {
    provider: "github",
    deliveryId,
    eventType: eventHeader,
    action,
    repository,
    ref: `refs/heads/${branch}`,
    sha,
    observedAt,
    check: { name: checkName, status, conclusion },
  };
}

/**
 * Convert a stored relay receipt into the existing durable Conduit receipt boundary.
 *
 * Webhooks are intentionally ingested as `not-green`; a later exact-check poll can promote the
 * same SHA to the canonical green event without creating a second action plan.
 */
export function relayReceiptToSourceReceipt(
  receipt: RelayReceipt,
  sourceId: string,
): SourceReceipt {
  const check = receipt.check;
  const payload: JsonObject = {
    source: "cloudflare-relay",
    eventType: receipt.eventType,
    state: receipt.state,
    ...(receipt.action === undefined ? {} : { action: receipt.action }),
    ...(check === undefined
      ? {}
      : {
          check: {
            ...(check.name === undefined ? {} : { name: check.name }),
            status: check.status,
            ...(check.conclusion === undefined
              ? {}
              : { conclusion: check.conclusion }),
          },
        }),
  };
  return {
    receiptId: receipt.receiptId,
    deliveryId: receipt.deliveryId,
    sourceId,
    provider: "github",
    repository: receipt.repository,
    ref: receipt.ref,
    sha: receipt.sha,
    state: receipt.state,
    observedAt: receipt.observedAt,
    payload,
  };
}
/**
 * Runtime dependencies used by the relay's public HTTP request handler.
 */
export interface RelayHandlerOptions {
  /** Durable mailbox receiving normalized webhook drafts. */
  readonly mailbox: DurableMailbox;
  /** GitHub webhook signing secret resolved from a runtime binding. */
  readonly webhookSecret: string;
  /** Conduit mailbox bearer token resolved from a runtime binding. */
  readonly mailboxToken: string;
  /** Maximum raw request body size accepted before signature verification. */
  readonly maxBodyBytes: number;
  /** Injectable clock used for webhook observation timestamps. */
  readonly now: Clock | undefined;
}

/**
 * Create handler options with the default raw-body bound.
 */
export function defaultRelayHandlerOptions(
  mailbox: DurableMailbox,
  webhookSecret: string,
  mailboxToken: string,
  now: Clock | undefined = undefined,
): RelayHandlerOptions {
  return {
    mailbox,
    webhookSecret,
    mailboxToken,
    maxBodyBytes: DEFAULT_RELAY_BODY_MAX_BYTES,
    now,
  };
}

/**
 * Handle one relay Worker request.
 *
 * The webhook route verifies the raw body before normalization. Mailbox routes require a bearer
 * token. Responses contain only bounded status data and never echo request headers, body content,
 * signing secrets, or bearer credentials.
 */
export async function handleRelayRequest(
  request: Request,
  options: RelayHandlerOptions,
): Promise<Response> {
  validateHandlerOptions(options);
  const path = new URL(request.url).pathname;

  if (path === GITHUB_WEBHOOK_PATH && request.method === "POST") {
    return handleWebhook(request, options);
  }
  if (path === RELAY_MAILBOX_PATH && request.method === "GET") {
    if (!hasBearerToken(request.headers, options.mailboxToken)) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }
    try {
      const url = new URL(request.url);
      const batch = await options.mailbox.readBatch({
        partition: parseQueryPartition(url),
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: parseQueryLimit(url.searchParams.get("limit")),
        replay: parseReplay(url.searchParams.get("replay")),
      });
      return jsonResponse(batch, 200);
    } catch (error) {
      return mailboxErrorResponse(error);
    }
  }
  if (path === RELAY_ACKNOWLEDGE_PATH && request.method === "POST") {
    if (!hasBearerToken(request.headers, options.mailboxToken)) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }
    try {
      const body = await readBody(request, MAX_ACKNOWLEDGE_BODY_BYTES);
      const document = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(body),
      ) as unknown;
      const record = asRecord(document);
      if (record === undefined || typeof record.cursor !== "string") {
        return jsonResponse({ error: "invalid-acknowledgment" }, 400);
      }
      const result = await options.mailbox.acknowledge({
        partition: parseRecordPartition(record),
        cursor: record.cursor,
      });
      return jsonResponse(result, 200);
    } catch (error) {
      if (
        error instanceof RelayRequestError &&
        error.kind === "body-too-large"
      ) {
        return jsonResponse({ error: "body-too-large" }, 413);
      }
      if (error instanceof SyntaxError || error instanceof TypeError) {
        return jsonResponse({ error: "invalid-acknowledgment" }, 400);
      }
      return mailboxErrorResponse(error);
    }
  }

  return jsonResponse({ error: "not-found" }, 404);
}

/**
 * Compatibility name for embedding the relay request handler in a Worker adapter.
 */
export const handleCloudflareRelayRequest = handleRelayRequest;

async function handleWebhook(
  request: Request,
  options: RelayHandlerOptions,
): Promise<Response> {
  let body: Uint8Array;
  try {
    body = await readBody(request, options.maxBodyBytes);
  } catch (error) {
    if (error instanceof RelayRequestError && error.kind === "body-too-large") {
      return jsonResponse({ error: "body-too-large" }, 413);
    }
    return jsonResponse({ error: "invalid-webhook" }, 400);
  }
  if (
    !(await verifyGitHubWebhookSignature(
      body,
      request.headers.get("x-hub-signature-256"),
      options.webhookSecret,
    ))
  ) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  let draft: RelayReceiptDraft;
  try {
    draft = normalizeGitHubWebhook(
      body,
      request.headers,
      options.now?.() ?? new Date(),
    );
  } catch (error) {
    if (error instanceof RelayRequestError) {
      return jsonResponse({ error: error.kind }, 400);
    }
    return jsonResponse({ error: "invalid-webhook" }, 400);
  }

  try {
    const result = await options.mailbox.accept(draft);
    if (result.status === "conflict") {
      return jsonResponse({ error: "delivery-conflict" }, 409);
    }
    if (result.status === "full" || result.receipt === undefined) {
      return jsonResponse({ error: "mailbox-unavailable" }, 503);
    }
    return jsonResponse(
      {
        accepted: true,
        duplicate: result.status === "duplicate",
        receiptId: result.receipt.receiptId,
        sequence: result.receipt.sequence,
      },
      202,
    );
  } catch {
    return jsonResponse({ error: "mailbox-unavailable" }, 503);
  }
}

async function readBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maxBytes) {
      throw new RelayRequestError("body-too-large");
    }
  }

  const stream = request.body;
  if (stream === null) {
    return new Uint8Array();
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      const chunk = next.value;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new RelayRequestError("body-too-large");
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function hasBearerToken(headers: RelayHeaders, expected: string): boolean {
  if (expected.length === 0) {
    return false;
  }
  const value = headers.get("authorization");
  if (value === null || !value.startsWith("Bearer ")) {
    return false;
  }
  return constantTimeStringEqual(value.slice("Bearer ".length), expected);
}

function constantTimeStringEqual(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const length = Math.max(leftBytes.length, rightBytes.length);
  let difference = leftBytes.length ^ rightBytes.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return difference === 0;
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function requiredHeader(
  headers: RelayHeaders,
  name: string,
  maxBytes: number,
): string {
  const value = boundedText(headers.get(name), maxBytes);
  if (value === undefined) {
    throw new RelayRequestError("invalid-webhook");
  }
  return value;
}

function requiredText(value: unknown, maxBytes: number): string {
  const text = boundedText(value, maxBytes);
  if (text === undefined) {
    throw new RelayRequestError("invalid-webhook");
  }
  return text;
}

function revisionText(value: unknown): string {
  const sha = requiredText(value, MAX_SHA_BYTES);
  if (sha.includes("/")) {
    throw new RelayRequestError("invalid-webhook");
  }
  return sha;
}

function optionalText(value: unknown, maxBytes: number): string | undefined {
  try {
    return validateOptionalText(value, maxBytes);
  } catch {
    throw new RelayRequestError("invalid-webhook");
  }
}

function boundedText(value: unknown, maxBytes: number): string | undefined {
  try {
    return validateBoundedText(value, maxBytes);
  } catch {
    throw new RelayRequestError("invalid-webhook");
  }
}

function eventTimestamp(values: readonly unknown[], fallback: string): string {
  try {
    return validateEventTimestamp(values, fallback);
  } catch {
    throw new RelayRequestError("invalid-webhook");
  }
}

function checkStatus(value: unknown): GitHubCheckStatus {
  try {
    return validateCheckStatus(value);
  } catch {
    throw new RelayRequestError("invalid-webhook");
  }
}

function checkConclusion(
  value: unknown,
  status: GitHubCheckStatus,
): GitHubCheckConclusion | undefined {
  try {
    return validateCheckConclusion(value, status);
  } catch {
    throw new RelayRequestError("invalid-webhook");
  }
}

function parseQueryLimit(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  if (!/^\d+$/.test(value)) {
    throw new RelayMailboxError("invalid-limit");
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit)) {
    throw new RelayMailboxError("invalid-limit");
  }
  return limit;
}

function parseQueryPartition(url: URL): RelayMailboxPartition | undefined {
  return parsePartitionValues(
    url.searchParams.get("repository"),
    url.searchParams.get("ref"),
  );
}

function parseRecordPartition(
  record: Record<string, unknown>,
): RelayMailboxPartition | undefined {
  const repository = record.repository;
  const ref = record.ref;
  if (repository === undefined && ref === undefined) {
    return undefined;
  }
  if (typeof repository !== "string" || typeof ref !== "string") {
    throw new RelayMailboxError("invalid-partition");
  }
  return parsePartitionValues(repository, ref);
}

function parsePartitionValues(
  repository: string | null,
  ref: string | null,
): RelayMailboxPartition | undefined {
  if (repository === null && ref === null) {
    return undefined;
  }
  if (repository === null || ref === null) {
    throw new RelayMailboxError("invalid-partition");
  }
  return { repository, ref };
}

function parseReplay(value: string | null): boolean {
  if (value === null || value === "false" || value === "0") {
    return false;
  }
  if (value === "true" || value === "1") {
    return true;
  }
  throw new RelayMailboxError("invalid-cursor");
}

function validateHandlerOptions(options: RelayHandlerOptions): void {
  if (
    options.webhookSecret.length === 0 ||
    options.mailboxToken.length === 0 ||
    !Number.isSafeInteger(options.maxBodyBytes) ||
    options.maxBodyBytes < 1
  ) {
    throw new RangeError("relay handler options are invalid");
  }
}

function mailboxErrorResponse(error: unknown): Response {
  if (error instanceof RelayMailboxError) {
    if (
      error.kind === "invalid-partition" ||
      error.kind === "invalid-limit" ||
      error.kind === "invalid-cursor"
    ) {
      return jsonResponse({ error: error.kind }, 400);
    }
    if (error.kind === "mailbox-full") {
      return jsonResponse({ error: "mailbox-unavailable" }, 503);
    }
  }
  return jsonResponse({ error: "mailbox-unavailable" }, 503);
}

function jsonResponse(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    },
  });
}
