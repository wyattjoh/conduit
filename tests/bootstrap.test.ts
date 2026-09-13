import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  ConduitApplication,
  ConfigValidationError,
  ReceiptValidationError,
  RecordingActionExecutor,
  canonicalEventKey,
  parseConfig,
  parseSourceReceipt,
  type ActionExecutionRequest,
  type ActionExecutor,
  type ConduitConfig,
  type SourceReceipt,
} from "../src/index.ts";

const temporaryDirectories: string[] = [];

async function makeTemporaryDatabase(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "conduit-test-"));
  temporaryDirectories.push(directory);
  return join(directory, "conduit.sqlite");
}

function makeConfig(overrides: Record<string, unknown> = {}): ConduitConfig {
  return parseConfig({
    version: 1,
    secrets: [{ name: "synthetic-token" }],
    sources: [
      {
        id: "upstream",
        provider: "synthetic",
        repository: "example/devenv-agents",
        ref: "refs/heads/main",
        observationModes: ["synthetic"],
        secretRef: "synthetic-token",
      },
    ],
    routes: [
      {
        id: "record-green",
        sourceId: "upstream",
        predicate: { state: "green" },
        actionIds: ["record-revision"],
      },
    ],
    actions: [
      {
        id: "record-revision",
        kind: "record",
        label: "recorded upstream revision",
        secretRef: "synthetic-token",
      },
    ],
    ...overrides,
  });
}

function makeReceipt(
  receiptId: string,
  sha = "abc123",
  observedAt = "2026-09-13T12:00:00.000Z",
): SourceReceipt {
  return {
    receiptId,
    deliveryId: `delivery-${receiptId}`,
    sourceId: "upstream",
    provider: "synthetic",
    repository: "example/devenv-agents",
    ref: "refs/heads/main",
    sha,
    state: "green",
    observedAt,
    payload: { source: "test" },
  };
}

function makeOptions(
  databasePath: string,
  executor: ActionExecutor,
  now: () => Date,
  leaseDurationMs = 1_000,
) {
  return {
    databasePath,
    executor,
    now,
    leaseDurationMs,
    maxAttempts: 3,
    retryBaseDelayMs: 10,
    maxOutcomeBytes: 512,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(async (directory) => rm(directory, { recursive: true })),
  );
});

describe("configuration", () => {
  test("validates source, route, action, and named secret references", () => {
    const config = makeConfig();

    expect(config.version).toBe(1);
    expect(config.sources[0]?.secretRef).toBe("synthetic-token");
    expect(config.routes[0]?.actionIds).toEqual(["record-revision"]);
    expect(config.actions[0]?.kind).toBe("record");
    expect(config.revision).toMatch(/^[a-f0-9]{64}$/);
  });

  test("rejects unresolved references and secret values before processing", () => {
    expect(() =>
      makeConfig({
        secrets: [{ name: "synthetic-token", value: "must-not-be-here" }],
        routes: [
          {
            id: "record-green",
            sourceId: "missing-source",
            predicate: { state: "green" },
            actionIds: ["missing-action"],
          },
        ],
      }),
    ).toThrow(ConfigValidationError);
  });
});

describe("durable routed actions", () => {
  test("turns one synthetic receipt into one durable event and recording outcome", async () => {
    const databasePath = await makeTemporaryDatabase();
    const executor = new RecordingActionExecutor();
    const application = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        executor,
        () => new Date("2026-09-13T12:01:00.000Z"),
      ),
    );

    const ingestion = application.ingestReceipt(makeReceipt("receipt-1"));
    const run = await application.runNextAction();
    const snapshot = application.inspect();

    expect(ingestion.receiptAccepted).toBe(true);
    expect(ingestion.canonicalEventCreated).toBe(true);
    expect(ingestion.plannedActionIds).toHaveLength(1);
    expect(run?.status).toBe("succeeded");
    expect(executor.invocations).toHaveLength(1);
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.actions[0]?.status).toBe("succeeded");
    expect(snapshot.actions[0]?.outcome?.summary).toContain(
      "recorded upstream revision",
    );

    application.close();
  });

  test("retains a non-green receipt without planning executable work", async () => {
    const databasePath = await makeTemporaryDatabase();
    const executor = new RecordingActionExecutor();
    const application = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        executor,
        () => new Date("2026-09-13T12:01:00.000Z"),
      ),
    );

    const receipt = application.ingestReceipt({
      ...makeReceipt("receipt-not-green"),
      state: "not-green",
    });
    const runs = await application.runPendingActions();
    const snapshot = application.inspect();

    expect(receipt.receiptAccepted).toBe(true);
    expect(receipt.canonicalEventCreated).toBe(false);
    expect(receipt.eventKey).toBeUndefined();
    expect(receipt.plannedActionIds).toEqual([]);
    expect(runs).toEqual([]);
    expect(snapshot.receipts).toHaveLength(1);
    expect(snapshot.events).toEqual([]);
    expect(snapshot.actions).toEqual([]);

    application.close();
  });

  test("uses the stored canonical event for plans added by a later configuration", async () => {
    const databasePath = await makeTemporaryDatabase();
    const firstApplication = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
      ),
    );

    await firstApplication.ingestReceipt(makeReceipt("receipt-original"));
    await firstApplication.runNextAction();
    firstApplication.close();

    const secondRequests: ActionExecutionRequest[] = [];
    const secondExecutor: ActionExecutor = {
      async execute(request) {
        secondRequests.push(request);
        return {
          status: "succeeded",
          summary: "recorded later action",
          evidence: undefined,
          externalId: undefined,
        };
      },
    };
    const secondApplication = new ConduitApplication(
      makeConfig({
        sources: [
          {
            id: "upstream",
            provider: "synthetic",
            repository: "example/devenv-agents",
            ref: "refs/heads/main",
            observationModes: ["synthetic"],
            secretRef: "synthetic-token",
          },
          {
            id: "upstream-alias",
            provider: "synthetic",
            repository: "example/devenv-agents",
            ref: "refs/heads/main",
            observationModes: ["synthetic"],
            secretRef: "synthetic-token",
          },
        ],
        routes: [
          {
            id: "record-new-action",
            sourceId: "upstream-alias",
            predicate: { state: "green" },
            actionIds: ["record-new-action"],
          },
        ],
        actions: [
          {
            id: "record-new-action",
            kind: "record",
            label: "recorded later action",
            secretRef: "synthetic-token",
          },
        ],
      }),
      makeOptions(
        databasePath,
        secondExecutor,
        () => new Date("2026-09-13T12:06:00.000Z"),
      ),
    );

    const laterReceipt = makeReceipt(
      "receipt-later",
      "abc123",
      "2026-09-13T12:05:00.000Z",
    );
    const ingestion = secondApplication.ingestReceipt({
      ...laterReceipt,
      sourceId: "upstream-alias",
    });
    await secondApplication.runPendingActions();

    expect(ingestion.plannedActionIds).toHaveLength(1);
    expect(secondRequests).toHaveLength(1);
    expect(secondRequests[0]?.event.firstReceiptId).toBe("receipt-original");
    expect(secondRequests[0]?.event.firstObservedAt).toBe(
      "2026-09-13T12:00:00.000Z",
    );
    expect(secondRequests[0]?.event.sourceId).toBe("upstream");

    secondApplication.close();
  });

  test("keeps distinct repository and ref identities distinct", async () => {
    const databasePath = await makeTemporaryDatabase();
    const executor = new RecordingActionExecutor();
    const application = new ConduitApplication(
      makeConfig({
        sources: [
          {
            id: "left-source",
            provider: "synthetic",
            repository: "a",
            ref: "b/c",
            observationModes: ["synthetic"],
            secretRef: "synthetic-token",
          },
          {
            id: "right-source",
            provider: "synthetic",
            repository: "a/b",
            ref: "c",
            observationModes: ["synthetic"],
            secretRef: "synthetic-token",
          },
        ],
        routes: [
          {
            id: "left-route",
            sourceId: "left-source",
            predicate: { state: "green" },
            actionIds: ["record-revision"],
          },
          {
            id: "right-route",
            sourceId: "right-source",
            predicate: { state: "green" },
            actionIds: ["record-revision"],
          },
        ],
      }),
      makeOptions(
        databasePath,
        executor,
        () => new Date("2026-09-13T12:01:00.000Z"),
      ),
    );
    const leftReceipt = {
      ...makeReceipt("receipt-left"),
      sourceId: "left-source",
      repository: "a",
      ref: "b/c",
    } satisfies SourceReceipt;
    const rightReceipt = {
      ...makeReceipt("receipt-right"),
      sourceId: "right-source",
      repository: "a/b",
      ref: "c",
    } satisfies SourceReceipt;

    expect(canonicalEventKey(leftReceipt)).not.toBe(
      canonicalEventKey(rightReceipt),
    );
    application.ingestReceipt(leftReceipt);
    application.ingestReceipt(rightReceipt);
    await application.runPendingActions();

    const events = application.inspect().events;
    expect(events).toHaveLength(2);
    expect(new Set(events.map((event) => event.eventKey)).size).toBe(2);
    expect(executor.invocations).toHaveLength(2);

    application.close();
  });

  test("deduplicates repeated canonical observations while retaining receipts", async () => {
    const databasePath = await makeTemporaryDatabase();
    const executor = new RecordingActionExecutor();
    const application = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        executor,
        () => new Date("2026-09-13T12:01:00.000Z"),
      ),
    );

    const first = application.ingestReceipt(makeReceipt("receipt-1"));
    const second = application.ingestReceipt(makeReceipt("receipt-2"));
    await application.runPendingActions();
    const snapshot = application.inspect();

    expect(first.canonicalEventCreated).toBe(true);
    expect(second.canonicalEventCreated).toBe(false);
    expect(second.plannedActionIds).toEqual([]);
    expect(snapshot.receipts).toHaveLength(2);
    expect(snapshot.events).toHaveLength(1);
    expect(executor.invocations).toHaveLength(1);

    application.close();
  });

  test("rejects parseable but non-ISO receipt timestamps", () => {
    const nonIsoValues = [
      "09/13/2026",
      "2026-09-13",
      "2026-09-13 12:00:00",
      "2026-02-30T12:00:00Z",
      "not-a-date",
    ];

    for (const observedAt of nonIsoValues) {
      expect(() =>
        parseSourceReceipt({ ...makeReceipt("invalid-time"), observedAt }),
      ).toThrow(ReceiptValidationError);
    }

    expect(
      parseSourceReceipt({
        ...makeReceipt("offset-time"),
        observedAt: "2026-09-13T12:00:00+05:30",
      }).observedAt,
    ).toBe("2026-09-13T12:00:00+05:30");
  });

  test("bounds terminal executor evidence before persisting it", async () => {
    const databasePath = await makeTemporaryDatabase();
    const executor: ActionExecutor = {
      async execute() {
        return {
          status: "succeeded",
          summary: "x".repeat(10_000),
          evidence: { payload: "y".repeat(10_000) },
          externalId: "external-id",
        };
      },
    };
    const application = new ConduitApplication(
      makeConfig({
        actions: [
          {
            id: "record-revision",
            kind: "record",
            label: "recorded upstream revision",
            secretRef: "synthetic-token",
            maxOutcomeBytes: 128,
          },
        ],
      }),
      {
        ...makeOptions(
          databasePath,
          executor,
          () => new Date("2026-09-13T12:01:00.000Z"),
        ),
        maxOutcomeBytes: 128,
      },
    );

    await application.ingestReceipt(makeReceipt("receipt-1"));
    await application.runNextAction();
    const outcome = application.inspect().actions[0]?.outcome;

    expect(outcome?.evidence).toBeUndefined();
    expect(
      Buffer.byteLength(JSON.stringify(outcome ?? null), "utf8"),
    ).toBeLessThanOrEqual(128);

    application.close();
  });

  test("restarts from a durable receipt and recovers an expired lease", async () => {
    const databasePath = await makeTemporaryDatabase();
    let now = new Date("2026-09-13T12:00:00.000Z");
    const firstExecutor = new RecordingActionExecutor();
    const firstApplication = new ConduitApplication(
      makeConfig(),
      makeOptions(databasePath, firstExecutor, () => now, 50),
    );

    firstApplication.ingestReceipt(makeReceipt("receipt-1"));
    const claim = firstApplication.claimNextAction();
    expect(claim?.planId).toBeTruthy();
    firstApplication.close();

    now = new Date("2026-09-13T12:01:00.000Z");
    const restartedExecutor = new RecordingActionExecutor();
    const restartedApplication = new ConduitApplication(
      makeConfig(),
      makeOptions(databasePath, restartedExecutor, () => now, 50),
    );

    const runs = await restartedApplication.runPendingActions();
    const snapshot = restartedApplication.inspect();

    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("succeeded");
    expect(restartedExecutor.invocations).toHaveLength(1);
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.actions[0]?.attempts).toBe(2);
    expect(snapshot.actions[0]?.status).toBe("succeeded");
    expect(claim?.leaseId).toBeTruthy();

    restartedApplication.close();
  });
});
