import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import type {
  ActionConfig,
  ActionExecutionResult,
  ActionOutcome,
  ActionPlanStatus,
  ActionRunResult,
  ActionSnapshot,
  ApplicationSnapshot,
  CanonicalEvent,
  ConduitConfig,
  ClaimedAction,
  EventSnapshot,
  IngestionResult,
  JsonObject,
  PlannedAction,
  ReceiptSnapshot,
  SourceCursor,
  SourceCursorSnapshot,
  SourcePollError,
  SourceReceipt,
} from "./types.ts";

const SCHEMA_VERSION = 2;

type SqlRow = Record<string, unknown>;
type RunMetadata = { readonly changes: number };
type PersistedOutcome = ActionOutcome;

/**
 * Durable SQLite ledger for receipts, canonical events, action plans, leases, and outcomes.
 */
export class EventLedger {
  private readonly database: Database;

  /**
   * Open or create a versioned Conduit SQLite database.
   *
   * @param databasePath SQLite filename, or `:memory:` for an isolated process.
   */
  constructor(databasePath: string) {
    this.database = new Database(databasePath);
    this.database.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.applyMigrations();
  }

  /**
   * Close the underlying SQLite connection.
   */
  close(): void {
    this.database.close();
  }

  /**
   * Persist a source receipt, canonical event, and action plans atomically.
   *
   * @param receipt Provider observation to retain for audit.
   * @param event Canonical event derived from the receipt, or undefined when it is not green.
   * @param plans Action plans routed from the canonical event.
   * @param receivedAt Local receipt timestamp.
   * @param sourceCursor Poll cursor to persist with the receipt, or undefined for non-polling input.
   * @returns Insert and deduplication details visible to the application.
   */
  recordReceiptAndPlans(
    receipt: SourceReceipt,
    event: CanonicalEvent | undefined,
    plans: readonly PlannedAction[],
    receivedAt: Date,
    sourceCursor: SourceCursor | undefined = undefined,
  ): IngestionResult {
    const receivedAtIso = toIso(receivedAt);
    let receiptAccepted = false;
    let canonicalEventCreated = false;
    const plannedActionIds: string[] = [];

    const transaction = this.database.transaction(() => {
      const receiptResult = this.database.run(
        `INSERT OR IGNORE INTO source_receipts (
          receipt_id,
          delivery_id,
          source_id,
          provider,
          repository,
          ref,
          sha,
          state,
          observed_at,
          payload_json,
          received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          receipt.receiptId,
          receipt.deliveryId ?? null,
          receipt.sourceId,
          receipt.provider,
          receipt.repository,
          receipt.ref,
          receipt.sha,
          receipt.state,
          receipt.observedAt,
          receipt.payload === undefined
            ? null
            : JSON.stringify(receipt.payload),
          receivedAtIso,
        ],
      ) as RunMetadata;
      receiptAccepted = receiptResult.changes === 1;

      if (!receiptAccepted || event === undefined) {
        if (sourceCursor !== undefined) {
          this.upsertSourceCursorUnsafe(sourceCursor);
        }
        return;
      }

      const eventResult = this.database.run(
        `INSERT OR IGNORE INTO canonical_events (
          event_key,
          source_id,
          provider,
          repository,
          ref,
          sha,
          state,
          first_receipt_id,
          first_observed_at,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event.eventKey,
          event.sourceId,
          event.provider,
          event.repository,
          event.ref,
          event.sha,
          event.state,
          event.firstReceiptId,
          event.firstObservedAt,
          event.createdAt,
        ],
      ) as RunMetadata;
      canonicalEventCreated = eventResult.changes === 1;
      const storedEventRow = this.database
        .query(
          `SELECT
             event_key,
             source_id,
             provider,
             repository,
             ref,
             sha,
             state,
             first_receipt_id,
             first_observed_at,
             created_at
           FROM canonical_events
           WHERE event_key = ?`,
        )
        .get(event.eventKey) as SqlRow | null;
      if (storedEventRow === null) {
        throw new Error(`Canonical event ${event.eventKey} was not persisted`);
      }
      const authoritativeEvent = canonicalEventFromRow(storedEventRow);

      for (const plan of plans) {
        const planInput = {
          ...plan.input,
          eventKey: authoritativeEvent.eventKey,
          sourceId: authoritativeEvent.sourceId,
          provider: authoritativeEvent.provider,
          repository: authoritativeEvent.repository,
          ref: authoritativeEvent.ref,
          sha: authoritativeEvent.sha,
          state: authoritativeEvent.state,
          actionId: plan.action.id,
        } satisfies JsonObject;
        const planResult = this.database.run(
          `INSERT OR IGNORE INTO action_plans (
            plan_id,
            event_key,
            action_id,
            config_revision,
            event_json,
            action_json,
            input_json,
            status,
            attempts,
            available_at,
            lease_id,
            lease_expires_at,
            outcome_json,
            created_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, NULL, NULL, NULL, ?, ?)`,
          [
            plan.planId,
            authoritativeEvent.eventKey,
            plan.action.id,
            plan.configRevision,
            JSON.stringify(authoritativeEvent),
            JSON.stringify(plan.action),
            JSON.stringify(planInput),
            receivedAtIso,
            receivedAtIso,
            receivedAtIso,
          ],
        ) as RunMetadata;
        if (planResult.changes === 1) {
          plannedActionIds.push(plan.planId);
        }
      }
      if (sourceCursor !== undefined) {
        this.upsertSourceCursorUnsafe(sourceCursor);
      }
    });

    transaction();

    return {
      receiptAccepted,
      canonicalEventCreated,
      eventKey: event?.eventKey,
      plannedActionIds,
    };
  }

  /**
   * Persist a source cursor when a poll returned no new observation or failed.
   *
   * @param cursor Source cursor and health state to retain.
   * @returns The cursor after it was durably persisted.
   */
  recordSourceCursor(cursor: SourceCursor): SourceCursor {
    const transaction = this.database.transaction(() => {
      this.upsertSourceCursorUnsafe(cursor);
    });
    transaction();
    return this.getSourceCursor(cursor.sourceId) ?? cursor;
  }

  /**
   * Return the durable cursor for one configured source.
   *
   * @param sourceId Configured source identifier.
   * @returns The source cursor, or undefined before its first poll attempt.
   */
  getSourceCursor(sourceId: string): SourceCursor | undefined {
    const row = this.database
      .query(
        `SELECT
           source_id,
           provider,
           repository,
           ref,
           provider_cursor,
           head_sha,
           etag,
           last_modified,
           last_successful_poll_at,
           last_polled_at,
           last_error_json
         FROM source_cursors
         WHERE source_id = ?`,
      )
      .get(sourceId) as SqlRow | null;
    return row === null ? undefined : sourceCursorFromRow(row);
  }

  /**
   * Return all durable source cursors in source identifier order.
   *
   * @returns Read-only source cursor and health projections.
   */
  listSourceCursors(): readonly SourceCursorSnapshot[] {
    const rows = this.database
      .query(
        `SELECT
           source_id,
           provider,
           repository,
           ref,
           provider_cursor,
           head_sha,
           etag,
           last_modified,
           last_successful_poll_at,
           last_polled_at,
           last_error_json
         FROM source_cursors
         ORDER BY source_id ASC`,
      )
      .all() as SqlRow[];
    return rows.map((row) => sourceCursorSnapshot(sourceCursorFromRow(row)));
  }

  /**
   * Requeue actions whose execution leases expired before completion.
   *
   * @param now Current time used to compare lease expiration.
   * @returns Number of action plans made eligible again.
   */
  recoverExpiredLeases(now: Date): number {
    let recovered = 0;
    const nowIso = toIso(now);
    const transaction = this.database.transaction(() => {
      recovered = this.recoverExpiredLeasesUnsafe(nowIso);
    });
    transaction();
    return recovered;
  }

  /**
   * Claim the oldest eligible action plan and create its execution attempt.
   *
   * @param now Current time for lease and availability comparisons.
   * @param leaseDurationMs Duration of the new lease in milliseconds.
   * @returns A leased action, or undefined when no action is ready.
   */
  claimNextAction(
    now: Date,
    leaseDurationMs: number,
  ): ClaimedAction | undefined {
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs < 1) {
      throw new RangeError("leaseDurationMs must be a positive safe integer");
    }

    const nowIso = toIso(now);
    let claimed: ClaimedAction | undefined;
    const transaction = this.database.transaction(() => {
      this.recoverExpiredLeasesUnsafe(nowIso);
      const row = this.database
        .query(
          `SELECT
             plan_id,
             config_revision,
             event_json,
             action_json,
             input_json,
             attempts
           FROM action_plans
           WHERE status = 'queued' AND available_at <= ?
           ORDER BY created_at ASC, plan_id ASC
           LIMIT 1`,
        )
        .get(nowIso) as SqlRow | null;

      if (row === null) {
        return;
      }

      const planId = stringColumn(row, "plan_id");
      const nextAttempt = numberColumn(row, "attempts") + 1;
      const leaseId = randomUUID();
      const attemptId = randomUUID();
      const leaseExpiresAt = toIso(new Date(now.getTime() + leaseDurationMs));

      this.database.run(
        `UPDATE action_plans
         SET status = 'running', attempts = ?, lease_id = ?, lease_expires_at = ?, updated_at = ?
         WHERE plan_id = ? AND status = 'queued'`,
        [nextAttempt, leaseId, leaseExpiresAt, nowIso, planId],
      );
      this.database.run(
        `INSERT INTO action_attempts (
           attempt_id,
           plan_id,
           attempt_number,
           lease_id,
           status,
           started_at,
           finished_at,
           outcome_json,
           error_message
         ) VALUES (?, ?, ?, ?, 'running', ?, NULL, NULL, NULL)`,
        [attemptId, planId, nextAttempt, leaseId, nowIso],
      );

      claimed = {
        planId,
        configRevision: stringColumn(row, "config_revision"),
        attemptId,
        leaseId,
        event: parseJson<CanonicalEvent>(row, "event_json"),
        action: parseJson<ActionConfig>(row, "action_json"),
        input: parseJson<JsonObject>(row, "input_json"),
        startedAt: nowIso,
      };
    });
    transaction();
    return claimed;
  }

  /**
   * Persist the result for a claimed action and decide whether it retries or terminates.
   *
   * @param claim Lease returned by claimNextAction.
   * @param result Executor result for this attempt.
   * @param finishedAt Current completion time.
   * @param maxAttempts Maximum attempts before a failed action becomes terminal.
   * @param retryBaseDelayMs Base delay used for exponential retry scheduling.
   * @param maxOutcomeBytes Maximum UTF-8 bytes retained for the outcome.
   * @returns The observed terminal or retrying status.
   */
  completeAction(
    claim: ClaimedAction,
    result: ActionExecutionResult,
    finishedAt: Date,
    maxAttempts: number,
    retryBaseDelayMs: number,
    maxOutcomeBytes: number,
  ): ActionRunResult {
    validateExecutionLimits(maxAttempts, retryBaseDelayMs, maxOutcomeBytes);
    const finishedAtIso = toIso(finishedAt);
    const outcome = boundOutcome(result, finishedAtIso, maxOutcomeBytes);
    const outcomeJson = JSON.stringify(outcome);
    let runStatus: ActionRunResult["status"] = "failed";

    const transaction = this.database.transaction(() => {
      const row = this.database
        .query(
          `SELECT status, attempts
           FROM action_plans
           WHERE plan_id = ? AND lease_id = ? AND status = 'running'`,
        )
        .get(claim.planId, claim.leaseId) as SqlRow | null;

      if (row === null) {
        throw new LeaseLostError(claim.planId);
      }

      const attempts = numberColumn(row, "attempts");
      const isSuccess = result.status === "succeeded";
      const isBlocked = result.status === "blocked";
      const canRetry = result.status === "failed" && attempts < maxAttempts;

      if (isSuccess) {
        runStatus = "succeeded";
        this.database.run(
          `UPDATE action_plans
           SET status = 'succeeded', lease_id = NULL, lease_expires_at = NULL,
               outcome_json = ?, updated_at = ?
           WHERE plan_id = ? AND lease_id = ?`,
          [outcomeJson, finishedAtIso, claim.planId, claim.leaseId],
        );
      } else if (isBlocked) {
        runStatus = "blocked";
        this.database.run(
          `UPDATE action_plans
           SET status = 'blocked', lease_id = NULL, lease_expires_at = NULL,
               outcome_json = ?, updated_at = ?
           WHERE plan_id = ? AND lease_id = ?`,
          [outcomeJson, finishedAtIso, claim.planId, claim.leaseId],
        );
      } else if (canRetry) {
        runStatus = "retrying";
        const delay = retryBaseDelayMs * 2 ** Math.max(0, attempts - 1);
        const availableAt = toIso(new Date(finishedAt.getTime() + delay));
        this.database.run(
          `UPDATE action_plans
           SET status = 'queued', lease_id = NULL, lease_expires_at = NULL,
               outcome_json = NULL, available_at = ?, updated_at = ?
           WHERE plan_id = ? AND lease_id = ?`,
          [availableAt, finishedAtIso, claim.planId, claim.leaseId],
        );
      } else {
        runStatus = "failed";
        this.database.run(
          `UPDATE action_plans
           SET status = 'failed', lease_id = NULL, lease_expires_at = NULL,
               outcome_json = ?, updated_at = ?
           WHERE plan_id = ? AND lease_id = ?`,
          [outcomeJson, finishedAtIso, claim.planId, claim.leaseId],
        );
      }

      this.database.run(
        `UPDATE action_attempts
         SET status = ?, finished_at = ?, outcome_json = ?, error_message = ?
         WHERE attempt_id = ? AND lease_id = ?`,
        [
          result.status,
          finishedAtIso,
          outcomeJson,
          result.status === "failed" ? outcome.summary : null,
          claim.attemptId,
          claim.leaseId,
        ],
      );
    });

    transaction();

    return {
      planId: claim.planId,
      attemptId: claim.attemptId,
      status: runStatus,
      outcome: terminalOutcome(runStatus, outcome),
    };
  }

  /**
   * Return all retained receipts in insertion order.
   *
   * @returns Read-only receipt projections.
   */
  listReceipts(): readonly ReceiptSnapshot[] {
    const rows = this.database
      .query(
        `SELECT
           receipt_id,
           delivery_id,
           source_id,
           provider,
           repository,
           ref,
           sha,
           state,
           observed_at,
           payload_json,
           received_at
         FROM source_receipts
         ORDER BY received_at ASC, receipt_id ASC`,
      )
      .all() as SqlRow[];
    return rows.map((row) => ({
      receiptId: stringColumn(row, "receipt_id"),
      deliveryId: nullableStringColumn(row, "delivery_id"),
      sourceId: stringColumn(row, "source_id"),
      provider: stringColumn(row, "provider") as SourceReceipt["provider"],
      repository: stringColumn(row, "repository"),
      ref: stringColumn(row, "ref"),
      sha: stringColumn(row, "sha"),
      state: stringColumn(row, "state") as SourceReceipt["state"],
      observedAt: stringColumn(row, "observed_at"),
      payload: nullableJsonObject(row, "payload_json"),
      receivedAt: stringColumn(row, "received_at"),
    }));
  }

  /**
   * Return all canonical events and their retained receipt counts.
   *
   * @returns Read-only canonical event projections.
   */
  listEvents(): readonly EventSnapshot[] {
    const rows = this.database
      .query(
        `SELECT
           event_key,
           source_id,
           provider,
           repository,
           ref,
           sha,
           state,
           first_receipt_id,
           first_observed_at,
           created_at,
           (SELECT COUNT(*) FROM source_receipts AS receipts
            WHERE receipts.provider = canonical_events.provider
              AND receipts.repository = canonical_events.repository
              AND receipts.ref = canonical_events.ref
              AND receipts.sha = canonical_events.sha
              AND receipts.state = canonical_events.state) AS receipt_count
         FROM canonical_events
         ORDER BY created_at ASC, event_key ASC`,
      )
      .all() as SqlRow[];
    return rows.map((row) => ({
      ...canonicalEventFromRow(row),
      receiptCount: numberColumn(row, "receipt_count"),
    }));
  }

  /**
   * Return all action plans, including their bounded terminal outcomes.
   *
   * @returns Read-only action-plan projections.
   */
  listActions(): readonly ActionSnapshot[] {
    const rows = this.database
      .query(
        `SELECT
           plan_id,
           event_key,
           action_id,
           config_revision,
           status,
           attempts,
           available_at,
           lease_id,
           lease_expires_at,
           outcome_json,
           created_at,
           updated_at
         FROM action_plans
         ORDER BY created_at ASC, plan_id ASC`,
      )
      .all() as SqlRow[];
    return rows.map((row) => ({
      planId: stringColumn(row, "plan_id"),
      eventKey: stringColumn(row, "event_key"),
      actionId: stringColumn(row, "action_id"),
      configRevision: stringColumn(row, "config_revision"),
      status: stringColumn(row, "status") as ActionPlanStatus,
      attempts: numberColumn(row, "attempts"),
      availableAt: stringColumn(row, "available_at"),
      leaseId: nullableStringColumn(row, "lease_id"),
      leaseExpiresAt: nullableStringColumn(row, "lease_expires_at"),
      outcome: nullableJson<ActionOutcome>(row, "outcome_json"),
      createdAt: stringColumn(row, "created_at"),
      updatedAt: stringColumn(row, "updated_at"),
    }));
  }

  /**
   * Build the complete read-only ledger projection.
   *
   * @param config Effective configuration to include in the projection.
   * @returns Configuration, receipts, events, and action plans for operators.
   */
  snapshot(config: ConduitConfig): ApplicationSnapshot {
    return {
      config,
      receipts: this.listReceipts(),
      events: this.listEvents(),
      sourceCursors: this.listSourceCursors(),
      actions: this.listActions(),
    };
  }

  private applyMigrations(): void {
    const currentVersionRow = this.database
      .query("PRAGMA user_version")
      .get() as SqlRow;
    const currentVersion = numberColumn(currentVersionRow, "user_version");
    if (currentVersion > SCHEMA_VERSION) {
      throw new Error(
        `Database schema version ${currentVersion} is newer than supported version ${SCHEMA_VERSION}`,
      );
    }

    const transaction = this.database.transaction(() => {
      for (
        let version = currentVersion + 1;
        version <= SCHEMA_VERSION;
        version += 1
      ) {
        if (version === 1) {
          this.database.exec(`
            CREATE TABLE IF NOT EXISTS source_receipts (
              receipt_id TEXT PRIMARY KEY NOT NULL,
              delivery_id TEXT,
              source_id TEXT NOT NULL,
              provider TEXT NOT NULL,
              repository TEXT NOT NULL,
              ref TEXT NOT NULL,
              sha TEXT NOT NULL,
              state TEXT NOT NULL CHECK (state IN ('green', 'not-green')),
              observed_at TEXT NOT NULL,
              payload_json TEXT,
              received_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS source_receipts_event_lookup
              ON source_receipts (provider, repository, ref, sha, state);

            CREATE TABLE IF NOT EXISTS canonical_events (
              event_key TEXT PRIMARY KEY NOT NULL,
              source_id TEXT NOT NULL,
              provider TEXT NOT NULL,
              repository TEXT NOT NULL,
              ref TEXT NOT NULL,
              sha TEXT NOT NULL,
              state TEXT NOT NULL CHECK (state = 'green'),
              first_receipt_id TEXT NOT NULL REFERENCES source_receipts(receipt_id),
              first_observed_at TEXT NOT NULL,
              created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS action_plans (
              plan_id TEXT PRIMARY KEY NOT NULL,
              event_key TEXT NOT NULL REFERENCES canonical_events(event_key),
              action_id TEXT NOT NULL,
              config_revision TEXT NOT NULL,
              event_json TEXT NOT NULL,
              action_json TEXT NOT NULL,
              input_json TEXT NOT NULL,
              status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'blocked')),
              attempts INTEGER NOT NULL CHECK (attempts >= 0),
              available_at TEXT NOT NULL,
              lease_id TEXT,
              lease_expires_at TEXT,
              outcome_json TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              UNIQUE (event_key, action_id, config_revision)
            );
            CREATE INDEX IF NOT EXISTS action_plans_queue
              ON action_plans (status, available_at, created_at);

            CREATE TABLE IF NOT EXISTS action_attempts (
              attempt_id TEXT PRIMARY KEY NOT NULL,
              plan_id TEXT NOT NULL REFERENCES action_plans(plan_id),
              attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
              lease_id TEXT NOT NULL,
              status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'blocked', 'expired')),
              started_at TEXT NOT NULL,
              finished_at TEXT,
              outcome_json TEXT,
              error_message TEXT,
              UNIQUE (plan_id, attempt_number)
            );
          `);
          this.database.exec(`PRAGMA user_version = ${version}`);
        }
        if (version === 2) {
          this.database.exec(`
            CREATE TABLE IF NOT EXISTS source_cursors (
              source_id TEXT PRIMARY KEY NOT NULL,
              provider TEXT NOT NULL,
              repository TEXT NOT NULL,
              ref TEXT NOT NULL,
              provider_cursor TEXT,
              head_sha TEXT,
              etag TEXT,
              last_modified TEXT,
              last_successful_poll_at TEXT,
              last_polled_at TEXT NOT NULL,
              last_error_json TEXT
            );
          `);
          this.database.exec(`PRAGMA user_version = ${version}`);
        }
      }
    });
    transaction();
  }

  private upsertSourceCursorUnsafe(cursor: SourceCursor): void {
    this.database.run(
      `INSERT INTO source_cursors (
         source_id,
         provider,
         repository,
         ref,
         provider_cursor,
         head_sha,
         etag,
         last_modified,
         last_successful_poll_at,
         last_polled_at,
         last_error_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET
         provider = excluded.provider,
         repository = excluded.repository,
         ref = excluded.ref,
         provider_cursor = excluded.provider_cursor,
         head_sha = excluded.head_sha,
         etag = excluded.etag,
         last_modified = excluded.last_modified,
         last_successful_poll_at = excluded.last_successful_poll_at,
         last_polled_at = excluded.last_polled_at,
         last_error_json = excluded.last_error_json`,
      [
        cursor.sourceId,
        cursor.provider,
        cursor.repository,
        cursor.ref,
        cursor.providerCursor ?? null,
        cursor.headSha ?? null,
        cursor.etag ?? null,
        cursor.lastModified ?? null,
        cursor.lastSuccessfulPollAt ?? null,
        cursor.lastPolledAt,
        cursor.lastError === undefined
          ? null
          : JSON.stringify(cursor.lastError),
      ],
    );
  }

  private recoverExpiredLeasesUnsafe(nowIso: string): number {
    const expiredAttempts = this.database.run(
      `UPDATE action_attempts
       SET status = 'expired', finished_at = ?, error_message = 'execution lease expired'
       WHERE status = 'running'
         AND attempt_id IN (
           SELECT attempt_id
           FROM action_attempts AS attempts
           JOIN action_plans AS plans ON plans.plan_id = attempts.plan_id
           WHERE attempts.status = 'running'
             AND plans.status = 'running'
             AND plans.lease_expires_at <= ?
         )`,
      [nowIso, nowIso],
    ) as RunMetadata;
    this.database.run(
      `UPDATE action_plans
       SET status = 'queued', lease_id = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE status = 'running' AND lease_expires_at <= ?`,
      [nowIso, nowIso],
    );
    return expiredAttempts.changes;
  }
}

/**
 * Error raised when a completion arrives after its action lease is no longer owned.
 */
export class LeaseLostError extends Error {
  /** Action-plan identifier whose lease was lost. */
  readonly planId: string;

  /**
   * Create a lease ownership error.
   *
   * @param planId Action-plan identifier that could not be completed.
   */
  constructor(planId: string) {
    super(`Action lease was lost for plan ${planId}`);
    this.name = "LeaseLostError";
    this.planId = planId;
  }
}

function validateExecutionLimits(
  maxAttempts: number,
  retryBaseDelayMs: number,
  maxOutcomeBytes: number,
): void {
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError("maxAttempts must be a positive safe integer");
  }
  if (!Number.isSafeInteger(retryBaseDelayMs) || retryBaseDelayMs < 0) {
    throw new RangeError(
      "retryBaseDelayMs must be a non-negative safe integer",
    );
  }
  if (!Number.isSafeInteger(maxOutcomeBytes) || maxOutcomeBytes < 128) {
    throw new RangeError("maxOutcomeBytes must be at least 128 bytes");
  }
}

function boundOutcome(
  result: ActionExecutionResult,
  finishedAt: string,
  maxOutcomeBytes: number,
): PersistedOutcome {
  const complete = (
    summary: string,
    evidence: JsonObject | undefined,
    externalId: string | undefined,
  ) =>
    ({
      status: result.status,
      summary,
      evidence,
      externalId,
      finishedAt,
    }) satisfies ActionOutcome;

  let outcome = complete(result.summary, result.evidence, result.externalId);
  if (byteLength(JSON.stringify(outcome)) <= maxOutcomeBytes) {
    return outcome;
  }

  outcome = complete(result.summary, undefined, result.externalId);
  if (byteLength(JSON.stringify(outcome)) <= maxOutcomeBytes) {
    return outcome;
  }

  outcome = complete(result.summary, undefined, undefined);
  if (byteLength(JSON.stringify(outcome)) <= maxOutcomeBytes) {
    return outcome;
  }

  let low = 0;
  let high = Array.from(result.summary).length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = complete(
      Array.from(result.summary).slice(0, middle).join(""),
      undefined,
      undefined,
    );
    if (byteLength(JSON.stringify(candidate)) <= maxOutcomeBytes) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return complete(
    Array.from(result.summary).slice(0, low).join(""),
    undefined,
    undefined,
  );
}

function terminalOutcome(
  status: ActionRunResult["status"],
  outcome: ActionOutcome,
): ActionOutcome | undefined {
  return status === "retrying" ? undefined : outcome;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function toIso(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new RangeError("date must be valid");
  }
  return date.toISOString();
}

/**
 * Redact opaque provider cursor values for operator-facing projections.
 *
 * @param cursor Durable runtime cursor returned by the source ledger.
 * @returns A snapshot containing presence flags instead of opaque cursor values.
 */
export function sourceCursorSnapshot(
  cursor: SourceCursor,
): SourceCursorSnapshot {
  return {
    sourceId: cursor.sourceId,
    provider: cursor.provider,
    repository: cursor.repository,
    ref: cursor.ref,
    hasProviderCursor: cursor.providerCursor !== undefined,
    hasEtag: cursor.etag !== undefined,
    hasLastModified: cursor.lastModified !== undefined,
    headSha: cursor.headSha,
    lastSuccessfulPollAt: cursor.lastSuccessfulPollAt,
    lastPolledAt: cursor.lastPolledAt,
    lastError: cursor.lastError,
  };
}

function sourceCursorFromRow(row: SqlRow): SourceCursor {
  return {
    sourceId: stringColumn(row, "source_id"),
    provider: stringColumn(row, "provider") as SourceCursor["provider"],
    repository: stringColumn(row, "repository"),
    ref: stringColumn(row, "ref"),
    providerCursor: nullableStringColumn(row, "provider_cursor"),
    headSha: nullableStringColumn(row, "head_sha"),
    etag: nullableStringColumn(row, "etag"),
    lastModified: nullableStringColumn(row, "last_modified"),
    lastSuccessfulPollAt: nullableStringColumn(row, "last_successful_poll_at"),
    lastPolledAt: stringColumn(row, "last_polled_at"),
    lastError: nullableJson<SourcePollError>(row, "last_error_json"),
  };
}

function canonicalEventFromRow(row: SqlRow): CanonicalEvent {
  return {
    eventKey: stringColumn(row, "event_key"),
    sourceId: stringColumn(row, "source_id"),
    provider: stringColumn(row, "provider") as CanonicalEvent["provider"],
    repository: stringColumn(row, "repository"),
    ref: stringColumn(row, "ref"),
    sha: stringColumn(row, "sha"),
    state: stringColumn(row, "state") as CanonicalEvent["state"],
    firstReceiptId: stringColumn(row, "first_receipt_id"),
    firstObservedAt: stringColumn(row, "first_observed_at"),
    createdAt: stringColumn(row, "created_at"),
  };
}

function stringColumn(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value !== "string") {
    throw new Error(`Expected text column ${column}`);
  }
  return value;
}

function nullableStringColumn(row: SqlRow, column: string): string | undefined {
  const value = row[column];
  if (value === null || value === undefined) {
    return undefined;
  }
  return stringColumn(row, column);
}

function numberColumn(row: SqlRow, column: string): number {
  const value = row[column];
  if (typeof value !== "number") {
    throw new Error(`Expected numeric column ${column}`);
  }
  return value;
}

function parseJson<T>(row: SqlRow, column: string): T {
  const value = stringColumn(row, column);
  return JSON.parse(value) as T;
}

function nullableJson<T>(row: SqlRow, column: string): T | undefined {
  const value = row[column];
  if (value === null || value === undefined) {
    return undefined;
  }
  return JSON.parse(stringColumn(row, column)) as T;
}

function nullableJsonObject(
  row: SqlRow,
  column: string,
): JsonObject | undefined {
  return nullableJson<JsonObject>(row, column);
}
