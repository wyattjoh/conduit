import type {
  Clock,
  GitHubCheckConclusion,
  GitHubCheckStatus,
} from "./types.ts";

/**
 * Public path used by GitHub to deliver signed webhook requests.
 */
export const GITHUB_WEBHOOK_PATH = "/webhooks/github";

/**
 * Public path used by Conduit to read ordered relay receipts.
 */
export const RELAY_MAILBOX_PATH = "/mailbox";

/**
 * Public path used by Conduit to acknowledge ordered relay receipts.
 */
export const RELAY_ACKNOWLEDGE_PATH = "/mailbox/ack";

/**
 * Stable Durable Object name used by the Cloudflare relay deployment.
 */
export const RELAY_MAILBOX_NAME = "github";

/**
 * Default maximum raw GitHub webhook body size accepted by the relay.
 */
export const DEFAULT_RELAY_BODY_MAX_BYTES = 256 * 1_024;

/**
 * Default retention period for accepted relay receipts.
 */
export const DEFAULT_RELAY_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * Default maximum number of receipts retained by one mailbox.
 */
export const DEFAULT_RELAY_MAX_RECEIPTS = 10_000;

/**
 * Default maximum number of receipts returned by one mailbox read.
 */
export const DEFAULT_RELAY_MAX_BATCH_SIZE = 100;

export const MAX_DELIVERY_ID_BYTES = 256;
export const MAX_EVENT_ACTION_BYTES = 128;
export const MAX_REPOSITORY_BYTES = 512;
export const MAX_REF_BYTES = 512;
export const MAX_SHA_BYTES = 256;
export const MAX_CURSOR_BYTES = 32;
export const MAX_ACKNOWLEDGE_BODY_BYTES = 1_024;
export const SIGNATURE_PATTERN = /^sha256=([0-9a-fA-F]{64})$/;
export const SUPPORTED_EVENTS = new Set<GitHubWebhookEventType>([
  "push",
  "check_run",
  "check_suite",
]);

/**
 * GitHub webhook event kinds normalized by the relay.
 */
export type GitHubWebhookEventType = "push" | "check_run" | "check_suite";

/**
 * A bounded check observation retained for check-related webhook deliveries.
 */
export interface RelayCheckObservation {
  /** Check name supplied by GitHub, or undefined for a check-suite envelope. */
  readonly name: string | undefined;
  /** Current GitHub check lifecycle state. */
  readonly status: GitHubCheckStatus;
  /** Terminal conclusion, or undefined while the check is active. */
  readonly conclusion: GitHubCheckConclusion | undefined;
}

/**
 * Normalized GitHub webhook data accepted before a mailbox sequence is assigned.
 */
export interface RelayReceiptDraft {
  /** Provider that produced the delivery. */
  readonly provider: "github";
  /** GitHub's stable delivery identifier. */
  readonly deliveryId: string;
  /** Supported GitHub event kind. */
  readonly eventType: GitHubWebhookEventType;
  /** GitHub event action, when the event supplies one. */
  readonly action: string | undefined;
  /** Repository full name from the GitHub envelope. */
  readonly repository: string;
  /** Branch or tag ref associated with the observation. */
  readonly ref: string;
  /** Revision SHA associated with the observation. */
  readonly sha: string;
  /** Provider or relay timestamp used for source normalization. */
  readonly observedAt: string;
  /** Bounded check detail for check-related events. */
  readonly check: RelayCheckObservation | undefined;
}

/**
 * A durable, ordered relay receipt safe to return to Conduit.
 */
export interface RelayReceipt extends RelayReceiptDraft {
  /** Explicit promotion state; a webhook alone never proves all required checks green. */
  readonly state: "not-green";
  /** Stable local receipt identifier derived from the provider delivery ID. */
  readonly receiptId: string;
  /** Monotonic mailbox sequence assigned on first acceptance. */
  readonly sequence: number;
  /** Timestamp at which the relay accepted the delivery. */
  readonly receivedAt: string;
}

/**
 * Configuration for one durable mailbox instance.
 */
export interface RelayMailboxOptions {
  /** Retention duration for both acknowledged and unacknowledged receipts. */
  readonly retentionMs: number;
  /** Maximum retained receipts before the mailbox reports capacity pressure. */
  readonly maxReceipts: number;
  /** Maximum read page size exposed by the mailbox contract. */
  readonly maxBatchSize: number;
  /** Injectable clock used for receipt timestamps and retention. */
  readonly now: Clock | undefined;
}

/**
 * Create mailbox options with the relay's bounded production defaults.
 */
export function defaultRelayMailboxOptions(
  now: Clock | undefined = undefined,
): RelayMailboxOptions {
  return {
    retentionMs: DEFAULT_RELAY_RETENTION_MS,
    maxReceipts: DEFAULT_RELAY_MAX_RECEIPTS,
    maxBatchSize: DEFAULT_RELAY_MAX_BATCH_SIZE,
    now,
  };
}

/**
 * Partition identity used to isolate one configured GitHub repository and ref in the mailbox.
 *
 * The relay does not receive Conduit's source ID from GitHub, so repository and ref form the
 * stable partition identity shared by webhook acceptance and Conduit reads.
 */
export interface RelayMailboxPartition {
  /** Repository full name used as the partition key. */
  readonly repository: string;
  /** Branch or tag ref used as the partition key. */
  readonly ref: string;
}

/**
 * Read request accepted by the mailbox and its HTTP client.
 */
export interface RelayMailboxReadRequest {
  /** Partition to read, or undefined when the mailbox has at most one partition. */
  readonly partition: RelayMailboxPartition | undefined;
  /** Last sequence already considered by the caller, or undefined for the beginning. */
  readonly cursor: string | undefined;
  /** Requested page size, or undefined for the configured maximum. */
  readonly limit: number | undefined;
  /** Whether acknowledged retained receipts should be returned again. */
  readonly replay: boolean;
}

/**
 * A page of ordered receipts returned by the mailbox.
 */
export interface RelayMailboxBatch {
  /** Canonicalized cursor used for this read. */
  readonly cursor: string;
  /** Cursor to use for the next read or acknowledgment. */
  readonly nextCursor: string;
  /** Whether another page is available after `nextCursor`. */
  readonly hasMore: boolean;
  /** Receipts in strictly increasing sequence order. */
  readonly receipts: readonly RelayReceipt[];
}

/**
 * Request used to advance one partition's cumulative acknowledgment cursor.
 */
export interface RelayMailboxAcknowledgeRequest {
  /** Partition whose cursor was durably processed by Conduit. */
  readonly partition: RelayMailboxPartition | undefined;
  /** Highest sequence durably processed by Conduit. */
  readonly cursor: string;
}

/**
 * Result of a cumulative mailbox acknowledgment.
 */
export interface RelayMailboxAcknowledgeResult {
  /** Highest sequence acknowledged after this operation. */
  readonly acknowledgedThrough: string;
  /** Whether this call advanced the durable acknowledgment cursor. */
  readonly advanced: boolean;
}

/**
 * Result of accepting one normalized webhook receipt.
 */
export interface RelayMailboxAcceptResult {
  /** Whether the delivery was new, a duplicate, conflicting, or rejected for capacity. */
  readonly status: "accepted" | "duplicate" | "conflict" | "full";
  /** Stored receipt for accepted and duplicate deliveries. */
  readonly receipt: RelayReceipt | undefined;
}

/**
 * Storage operations required by the durable mailbox implementation.
 */
export interface RelayMailboxStorage {
  /** Read one JSON-compatible value by key. */
  get(key: string): Promise<unknown>;
  /** Replace one JSON-compatible value by key. */
  put(key: string, value: unknown): Promise<void>;
}
