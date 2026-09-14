import {
  type RelayMailboxAcknowledgeRequest,
  type RelayMailboxAcknowledgeResult,
  type RelayMailboxAcceptResult,
  type RelayMailboxBatch,
  type RelayMailboxOptions,
  type RelayMailboxPartition,
  type RelayMailboxReadRequest,
  type RelayMailboxStorage,
  type RelayReceipt,
  type RelayReceiptDraft,
  defaultRelayMailboxOptions,
} from "./relay-contract.ts";
import {
  asRecord,
  decodeRelayReceipt,
  parseCursorValue,
  validatePartition,
  validateReceiptDraft,
  RelayValidationError,
} from "./relay-validation.ts";

const MAILBOX_STATE_KEY = "conduit-relay-mailbox-v2";
const MAILBOX_STATE_VERSION = 2 as const;

/**
 * In-memory storage adapter used by local contract tests and harmless previews.
 */
export class InMemoryRelayStorage implements RelayMailboxStorage {
  private readonly values = new Map<string, unknown>();

  /** Read one value from the in-memory store. */
  get(key: string): Promise<unknown> {
    return Promise.resolve(this.values.get(key));
  }

  /** Write one value to the in-memory store. */
  put(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }
}

/**
 * Stable mailbox error categories safe for local handling and HTTP status mapping.
 */
export type RelayMailboxErrorKind =
  | "invalid-partition"
  | "invalid-cursor"
  | "invalid-limit"
  | "mailbox-full"
  | "corrupt-state";

/**
 * Error raised when a mailbox request or persisted state violates its contract.
 */
export class RelayMailboxError extends Error {
  /** Stable error category; no provider body or secret is retained. */
  readonly kind: RelayMailboxErrorKind;

  /** Create a bounded mailbox contract error. */
  constructor(kind: RelayMailboxErrorKind) {
    super(`Relay mailbox ${kind.replaceAll("-", " ")}`);
    this.name = "RelayMailboxError";
    this.kind = kind;
  }
}

/**
 * Deep durable mailbox implementation used by both the Cloudflare object and local fakes.
 *
 * Reads never remove receipts. A cumulative acknowledgment advances the visible queue, while
 * `replay: true` can re-read retained receipts until retention expires them. Sequence cursors are
 * monotonic decimal strings and are deliberately independent of provider delivery identifiers.
 */
export class DurableMailbox {
  private readonly storage: RelayMailboxStorage;
  private readonly options: RelayMailboxOptions;
  private operationTail: Promise<void> = Promise.resolve();

  /** Create a mailbox over an injected durable storage adapter. */
  constructor(
    storage: RelayMailboxStorage,
    options: RelayMailboxOptions = defaultRelayMailboxOptions(),
  ) {
    validateMailboxOptions(options);
    this.storage = storage;
    this.options = options;
  }

  /**
   * Accept one normalized delivery and assign it a durable sequence.
   *
   * Delivery IDs are idempotent. A duplicate with the same normalized fields returns the original
   * receipt; a reused delivery ID with different fields is rejected as a conflict.
   */
  accept(draft: RelayReceiptDraft): Promise<RelayMailboxAcceptResult> {
    return this.serial(() => this.acceptUnsafe(draft));
  }

  /** Read one ordered page without removing or acknowledging any receipt. */
  readBatch(request: RelayMailboxReadRequest): Promise<RelayMailboxBatch> {
    return this.serial(() => this.readBatchUnsafe(request));
  }

  /** Advance the cumulative acknowledgment cursor after local durable persistence. */
  acknowledge(
    request: RelayMailboxAcknowledgeRequest,
  ): Promise<RelayMailboxAcknowledgeResult> {
    return this.serial(() => this.acknowledgeUnsafe(request));
  }

  /** Explicitly purge receipts past the configured retention window. */
  purgeExpired(): Promise<number> {
    return this.serial(async () => {
      const state = await this.loadState();
      const { state: retained, removed } = this.pruneExpired(state);
      if (removed > 0) {
        await this.saveState(retained);
      }
      return removed;
    });
  }

  private async acceptUnsafe(
    draft: RelayReceiptDraft,
  ): Promise<RelayMailboxAcceptResult> {
    validateReceiptDraft(draft);
    let state = await this.loadState();
    const pruned = this.pruneExpired(state);
    state = pruned.state;
    const partitionKey = relayPartitionKey({
      repository: draft.repository,
      ref: draft.ref,
    });

    const existing = findStoredReceipt(state, draft.deliveryId);
    if (existing !== undefined) {
      if (sameDraft(existing, draft)) {
        if (pruned.removed > 0) {
          await this.saveState(state);
        }
        return { status: "duplicate", receipt: existing };
      }
      if (pruned.removed > 0) {
        await this.saveState(state);
      }
      return { status: "conflict", receipt: undefined };
    }

    if (countReceipts(state) >= this.options.maxReceipts) {
      if (pruned.removed > 0) {
        await this.saveState(state);
      }
      return { status: "full", receipt: undefined };
    }

    const partition = state.partitions[partitionKey] ?? emptyPartitionState();
    const receivedAt = this.currentTime().toISOString();
    const sequence = partition.nextSequence;
    if (
      !Number.isSafeInteger(sequence) ||
      sequence < 1 ||
      sequence === Number.MAX_SAFE_INTEGER
    ) {
      throw new RelayMailboxError("corrupt-state");
    }
    const receipt: RelayReceipt = {
      ...draft,
      receiptId: `github-webhook:${draft.deliveryId}`,
      sequence,
      state: "not-green",
      receivedAt,
    };
    state = {
      ...state,
      partitions: {
        ...state.partitions,
        [partitionKey]: {
          ...partition,
          nextSequence: sequence + 1,
          receipts: [...partition.receipts, receipt],
        },
      },
    };
    await this.saveState(state);
    return { status: "accepted", receipt };
  }

  private async readBatchUnsafe(
    request: RelayMailboxReadRequest,
  ): Promise<RelayMailboxBatch> {
    const cursor = parseCursor(request.cursor);
    const limit = parseLimit(request.limit, this.options.maxBatchSize);
    if (typeof request.replay !== "boolean") {
      throw new RelayMailboxError("invalid-cursor");
    }

    let state = await this.loadState();
    const pruned = this.pruneExpired(state);
    state = pruned.state;
    if (pruned.removed > 0) {
      await this.saveState(state);
    }

    const partitionKey = resolvePartitionKey(state, request.partition);
    const partition =
      partitionKey === undefined
        ? emptyPartitionState()
        : (state.partitions[partitionKey] ?? emptyPartitionState());
    const maximumSequence = partition.nextSequence - 1;
    if (cursor > maximumSequence) {
      throw new RelayMailboxError("invalid-cursor");
    }
    const startingCursor = request.replay
      ? cursor
      : Math.max(cursor, partition.acknowledgedThrough);
    const available = partition.receipts.filter(
      (receipt) =>
        receipt.sequence > startingCursor &&
        (request.replay || receipt.sequence > partition.acknowledgedThrough),
    );
    const receipts = available.slice(0, limit);
    const lastReceipt = receipts[receipts.length - 1];
    const nextCursor = lastReceipt?.sequence ?? cursor;
    const hasMore = available.some((receipt) => receipt.sequence > nextCursor);

    return {
      cursor: String(cursor),
      nextCursor: String(nextCursor),
      hasMore,
      receipts,
    };
  }

  private async acknowledgeUnsafe(
    request: RelayMailboxAcknowledgeRequest,
  ): Promise<RelayMailboxAcknowledgeResult> {
    const cursor = parseCursor(request.cursor);
    let state = await this.loadState();
    const pruned = this.pruneExpired(state);
    state = pruned.state;
    if (pruned.removed > 0) {
      await this.saveState(state);
    }

    const partitionKey = resolvePartitionKey(state, request.partition);
    const partition =
      partitionKey === undefined
        ? emptyPartitionState()
        : (state.partitions[partitionKey] ?? emptyPartitionState());
    if (cursor > partition.nextSequence - 1) {
      throw new RelayMailboxError("invalid-cursor");
    }
    if (cursor <= partition.acknowledgedThrough) {
      return {
        acknowledgedThrough: String(partition.acknowledgedThrough),
        advanced: false,
      };
    }

    if (partitionKey === undefined) {
      throw new RelayMailboxError("invalid-partition");
    }
    state = {
      ...state,
      partitions: {
        ...state.partitions,
        [partitionKey]: { ...partition, acknowledgedThrough: cursor },
      },
    };
    await this.saveState(state);
    return { acknowledgedThrough: String(cursor), advanced: true };
  }

  private pruneExpired(state: PersistedMailboxState): {
    readonly state: PersistedMailboxState;
    readonly removed: number;
  } {
    const cutoff = this.currentTime().getTime() - this.options.retentionMs;
    let removed = 0;
    let changed = false;
    const partitions: Record<string, PersistedMailboxPartitionState> = {};
    for (const [key, partition] of Object.entries(state.partitions)) {
      const receipts = partition.receipts.filter(
        (receipt) => Date.parse(receipt.receivedAt) > cutoff,
      );
      removed += partition.receipts.length - receipts.length;
      changed ||= receipts.length !== partition.receipts.length;
      partitions[key] =
        receipts.length === partition.receipts.length
          ? partition
          : { ...partition, receipts };
    }
    return {
      state: changed ? { ...state, partitions } : state,
      removed,
    };
  }

  private async loadState(): Promise<PersistedMailboxState> {
    const value = await this.storage.get(MAILBOX_STATE_KEY);
    if (value === undefined) {
      return { version: MAILBOX_STATE_VERSION, partitions: {} };
    }
    return parsePersistedMailboxState(value);
  }

  private saveState(state: PersistedMailboxState): Promise<void> {
    return this.storage.put(MAILBOX_STATE_KEY, state);
  }

  private currentTime(): Date {
    const current = this.options.now?.() ?? new Date();
    if (!(current instanceof Date) || Number.isNaN(current.getTime())) {
      throw new RangeError("relay clock must return a valid Date");
    }
    return current;
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.operationTail.then(operation);
    this.operationTail = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  }
}

interface PersistedMailboxPartitionState {
  readonly nextSequence: number;
  readonly acknowledgedThrough: number;
  readonly receipts: readonly RelayReceipt[];
}

interface PersistedMailboxState {
  readonly version: 2;
  readonly partitions: Readonly<Record<string, PersistedMailboxPartitionState>>;
}

function emptyPartitionState(): PersistedMailboxPartitionState {
  return { nextSequence: 1, acknowledgedThrough: 0, receipts: [] };
}

function countReceipts(state: PersistedMailboxState): number {
  return Object.values(state.partitions).reduce(
    (count, partition) => count + partition.receipts.length,
    0,
  );
}

function findStoredReceipt(
  state: PersistedMailboxState,
  deliveryId: string,
): RelayReceipt | undefined {
  for (const partition of Object.values(state.partitions)) {
    const receipt = partition.receipts.find(
      (candidate) => candidate.deliveryId === deliveryId,
    );
    if (receipt !== undefined) {
      return receipt;
    }
  }
  return undefined;
}

function relayPartitionKey(partition: RelayMailboxPartition): string {
  try {
    const validated = validatePartition(partition);
    return JSON.stringify([validated.repository, validated.ref]);
  } catch {
    throw new RelayMailboxError("invalid-partition");
  }
}

function resolvePartitionKey(
  state: PersistedMailboxState,
  partition: RelayMailboxPartition | undefined,
): string | undefined {
  if (partition !== undefined) {
    return relayPartitionKey(partition);
  }
  const keys = Object.keys(state.partitions);
  if (keys.length > 1) {
    throw new RelayMailboxError("invalid-partition");
  }
  return keys[0];
}

function parsePersistedMailboxState(value: unknown): PersistedMailboxState {
  const record = asRecord(value);
  const persistedPartitions =
    record === undefined ? undefined : asRecord(record.partitions);
  if (
    record === undefined ||
    record.version !== MAILBOX_STATE_VERSION ||
    persistedPartitions === undefined
  ) {
    throw new RelayMailboxError("corrupt-state");
  }
  const partitions: Record<string, PersistedMailboxPartitionState> = {};
  const deliveryIds = new Set<string>();
  for (const [key, valueForPartition] of Object.entries(persistedPartitions)) {
    const partition = parsePersistedPartition(valueForPartition);
    for (const receipt of partition.receipts) {
      if (
        relayPartitionKey({
          repository: receipt.repository,
          ref: receipt.ref,
        }) !== key ||
        deliveryIds.has(receipt.deliveryId)
      ) {
        throw new RelayMailboxError("corrupt-state");
      }
      deliveryIds.add(receipt.deliveryId);
    }
    partitions[key] = partition;
  }
  return { version: MAILBOX_STATE_VERSION, partitions };
}

function parsePersistedPartition(
  value: unknown,
): PersistedMailboxPartitionState {
  const record = asRecord(value);
  if (
    record === undefined ||
    typeof record.nextSequence !== "number" ||
    !Number.isSafeInteger(record.nextSequence) ||
    record.nextSequence < 1 ||
    typeof record.acknowledgedThrough !== "number" ||
    !Number.isSafeInteger(record.acknowledgedThrough) ||
    record.acknowledgedThrough < 0 ||
    record.acknowledgedThrough >= record.nextSequence ||
    !Array.isArray(record.receipts)
  ) {
    throw new RelayMailboxError("corrupt-state");
  }
  const receipts = record.receipts.map((receipt) =>
    parsePersistedReceipt(receipt),
  );
  const sequences = new Set<number>();
  let previousSequence = 0;
  for (const receipt of receipts) {
    if (
      receipt.sequence >= record.nextSequence ||
      receipt.sequence <= previousSequence ||
      sequences.has(receipt.sequence)
    ) {
      throw new RelayMailboxError("corrupt-state");
    }
    sequences.add(receipt.sequence);
    previousSequence = receipt.sequence;
  }
  return {
    nextSequence: record.nextSequence,
    acknowledgedThrough: record.acknowledgedThrough,
    receipts,
  };
}

function parsePersistedReceipt(value: unknown): RelayReceipt {
  try {
    return decodeRelayReceipt(value);
  } catch (error) {
    if (error instanceof RelayMailboxError) {
      throw error;
    }
    throw new RelayMailboxError("corrupt-state");
  }
}

function parseCursor(value: string | undefined): number {
  try {
    return parseCursorValue(value);
  } catch (error) {
    if (
      error instanceof RelayValidationError &&
      error.kind === "invalid-cursor"
    ) {
      throw new RelayMailboxError("invalid-cursor");
    }
    throw new RelayMailboxError("invalid-cursor");
  }
}

function validateMailboxOptions(options: RelayMailboxOptions): void {
  if (!Number.isSafeInteger(options.retentionMs) || options.retentionMs < 1) {
    throw new RangeError("retentionMs must be a positive safe integer");
  }
  if (!Number.isSafeInteger(options.maxReceipts) || options.maxReceipts < 1) {
    throw new RangeError("maxReceipts must be a positive safe integer");
  }
  if (!Number.isSafeInteger(options.maxBatchSize) || options.maxBatchSize < 1) {
    throw new RangeError("maxBatchSize must be a positive safe integer");
  }
}

function parseLimit(value: number | undefined, maxBatchSize: number): number {
  const limit = value ?? maxBatchSize;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxBatchSize) {
    throw new RelayMailboxError("invalid-limit");
  }
  return limit;
}

function sameDraft(left: RelayReceipt, right: RelayReceiptDraft): boolean {
  return (
    left.provider === right.provider &&
    left.deliveryId === right.deliveryId &&
    left.eventType === right.eventType &&
    left.action === right.action &&
    left.repository === right.repository &&
    left.ref === right.ref &&
    left.sha === right.sha &&
    left.observedAt === right.observedAt &&
    JSON.stringify(left.check) === JSON.stringify(right.check)
  );
}
