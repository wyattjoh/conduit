import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  ConfigValidationError,
  ConduitApplication,
  GitHubWorkflowProviderError,
  parseConfig,
  type GitHubWorkflowDispatchRequest,
  type GitHubWorkflowProvider,
  type GitHubWorkflowReconciliationResponse,
  type SecretResolver,
  type ConduitConfig,
} from "../src/index.ts";

const temporaryDirectories: string[] = [];

async function makeTemporaryDatabase(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "conduit-workflow-test-"));
  temporaryDirectories.push(directory);
  return join(directory, "conduit.sqlite");
}

function makeWorkflowAction(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "dispatch-update",
    kind: "workflow-dispatch",
    provider: "github",
    repository: "example/consumer",
    workflow: "update-agents.yml",
    ref: "main",
    inputs: {
      upstreamRevision: "$" + "{event.sha}",
      upstreamRepository: "{{event.repository}}",
    },
    secretRef: "github-token",
    ...overrides,
  };
}

function makeConfig(): ConduitConfig {
  return parseConfig({
    version: 1,
    secrets: [{ name: "github-token" }],
    sources: [
      {
        id: "upstream",
        provider: "synthetic",
        repository: "example/devenv-agents",
        ref: "refs/heads/main",
        observationModes: ["synthetic"],
      },
    ],
    routes: [
      {
        id: "dispatch-green",
        sourceId: "upstream",
        predicate: { state: "green" },
        actionIds: ["dispatch-update"],
      },
    ],
    actions: [makeWorkflowAction()],
  });
}

function makeReceipt(receiptId: string, sha = "abc123") {
  return {
    receiptId,
    deliveryId: `delivery-${receiptId}`,
    sourceId: "upstream",
    provider: "synthetic" as const,
    repository: "example/devenv-agents",
    ref: "refs/heads/main",
    sha,
    state: "green" as const,
    observedAt: "2026-09-13T12:00:00.000Z",
    payload: { source: "test" },
  };
}

function makeOptions(
  databasePath: string,
  provider: GitHubWorkflowProvider,
  secretResolver: SecretResolver,
  now: () => Date,
) {
  return {
    databasePath,
    executor: undefined,
    githubProvider: undefined,
    githubWorkflowProvider: provider,
    secretResolver,
    acquireProcessLease: true,
    now,
    leaseDurationMs: 1_000,
    maxAttempts: 3,
    retryBaseDelayMs: 10,
    maxOutcomeBytes: 4_096,
  };
}

function foundReconciliation(
  externalId = "run-123",
): GitHubWorkflowReconciliationResponse {
  return { status: "found", externalId };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(async (directory) => rm(directory, { recursive: true })),
  );
});

describe("GitHub workflow dispatch", () => {
  test("validates bounded typed inputs and requires a named credential", () => {
    expect(() =>
      parseConfig({
        version: 1,
        secrets: [],
        sources: [],
        routes: [],
        actions: [
          {
            id: "dispatch",
            kind: "workflow-dispatch",
            provider: "github",
            repository: "example/consumer",
            workflow: "update-agents.yml",
            ref: "main",
            inputs: { upstreamRevision: 42 },
          },
        ],
      }),
    ).toThrow(ConfigValidationError);

    expect(() =>
      parseConfig({
        version: 1,
        secrets: [],
        sources: [],
        routes: [],
        actions: [
          {
            id: "dispatch",
            kind: "workflow-dispatch",
            provider: "github",
            repository: "example/consumer",
            workflow: "update-agents.yml",
            ref: "main",
            inputs: { upstreamRevision: "x".repeat(1_025) },
            secretRef: "missing",
          },
        ],
      }),
    ).toThrow(ConfigValidationError);
  });

  test("enforces UTF-8 byte bounds beyond JSON Schema code-point limits", () => {
    const parseWorkflow = (action: Record<string, unknown>): ConduitConfig =>
      parseConfig({
        version: 1,
        secrets: [{ name: "github-token" }],
        sources: [],
        routes: [],
        actions: [makeWorkflowAction(action)],
      });

    for (const field of ["repository", "workflow", "ref"]) {
      expect(() => parseWorkflow({ [field]: "é".repeat(257) })).toThrow(
        ConfigValidationError,
      );
    }
    expect(() =>
      parseWorkflow({ inputs: { ["é".repeat(65)]: "value" } }),
    ).toThrow(ConfigValidationError);
    expect(() => parseWorkflow({ inputs: { value: "é".repeat(513) } })).toThrow(
      ConfigValidationError,
    );
    expect(() =>
      parseWorkflow({
        inputs: Object.fromEntries(
          Array.from({ length: 9 }, (_, index) => [
            `value-${index}`,
            "é".repeat(500),
          ]),
        ),
      }),
    ).toThrow(ConfigValidationError);
  });

  test("holds one database process lease at a time", async () => {
    const databasePath = await makeTemporaryDatabase();
    const provider: GitHubWorkflowProvider = {
      async getWorkflow() {
        return { exists: true };
      },
      async dispatch() {
        return { effect: "sent", externalId: undefined };
      },
      async reconcile() {
        return { status: "unknown", externalId: undefined };
      },
    };
    const secretResolver: SecretResolver = {
      async resolve() {
        return "runtime-only-github-token";
      },
    };
    const firstApplication = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        provider,
        secretResolver,
        () => new Date("2026-09-13T12:00:00.000Z"),
      ),
    );

    expect(
      () =>
        new ConduitApplication(
          makeConfig(),
          makeOptions(
            databasePath,
            provider,
            secretResolver,
            () => new Date("2026-09-13T12:00:00.000Z"),
          ),
        ),
    ).toThrow("already leased");

    firstApplication.close();
    const secondApplication = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        provider,
        secretResolver,
        () => new Date("2026-09-13T12:00:00.000Z"),
      ),
    );
    secondApplication.close();
  });

  test("renews action leases while provider execution is in flight", async () => {
    const databasePath = await makeTemporaryDatabase();
    const baseTime = new Date("2026-09-13T12:00:00.000Z").getTime();
    const startedAt = Date.now();
    const now = (): Date =>
      new Date(baseTime + Math.max(0, Date.now() - startedAt));
    let releaseDispatch: (() => void) | undefined;
    const dispatchFinished = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    const provider: GitHubWorkflowProvider = {
      async getWorkflow() {
        return { exists: true };
      },
      async dispatch() {
        await dispatchFinished;
        return { effect: "sent", externalId: "run-heartbeated" };
      },
      async reconcile() {
        return { status: "unknown", externalId: undefined };
      },
    };
    const application = new ConduitApplication(makeConfig(), {
      ...makeOptions(
        databasePath,
        provider,
        {
          async resolve() {
            return "runtime-only-github-token";
          },
        },
        now,
      ),
      leaseDurationMs: 60,
    });

    application.ingestReceipt(makeReceipt("receipt-1"));
    const runPromise = application.runNextAction();
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(application.claimNextAction()).toBeUndefined();
    releaseDispatch?.();
    expect((await runPromise)?.status).toBe("succeeded");

    application.close();
  });

  test("dispatches a routed event with resolved inputs and records the run identity", async () => {
    const databasePath = await makeTemporaryDatabase();
    const dispatches: GitHubWorkflowDispatchRequest[] = [];
    const resolvedNames: string[] = [];
    const provider: GitHubWorkflowProvider = {
      async getWorkflow() {
        return { exists: true };
      },
      async dispatch(request) {
        dispatches.push(request);
        return { effect: "sent", externalId: "run-123" };
      },
      async reconcile() {
        return foundReconciliation();
      },
    };
    const secretResolver: SecretResolver = {
      async resolve(name) {
        resolvedNames.push(name);
        return "runtime-only-github-token";
      },
    };
    const application = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        provider,
        secretResolver,
        () => new Date("2026-09-13T12:01:00.000Z"),
      ),
    );

    application.ingestReceipt(makeReceipt("receipt-1", "def456"));
    const run = await application.runNextAction();
    const snapshot = application.inspect();

    expect(run?.status).toBe("succeeded");
    expect(run?.outcome?.externalId).toBe("run-123");
    expect(run?.outcome?.externalEffect).toBe("sent");
    expect(resolvedNames).toEqual(["github-token"]);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.credential).toBe("runtime-only-github-token");
    expect(dispatches[0]?.inputs).toEqual({
      upstreamRevision: "def456",
      upstreamRepository: "example/devenv-agents",
    });
    expect(JSON.stringify(snapshot)).not.toContain("runtime-only-github-token");

    application.close();
  });

  test("distinguishes a known unsent failure from an uncertain dispatch before retrying", async () => {
    const databasePath = await makeTemporaryDatabase();
    let now = new Date("2026-09-13T12:01:00.000Z");
    let dispatchCount = 0;
    let reconciliationCount = 0;
    const provider: GitHubWorkflowProvider = {
      async getWorkflow() {
        return { exists: true };
      },
      async dispatch() {
        dispatchCount += 1;
        return dispatchCount === 1
          ? { effect: "not-sent", externalId: undefined }
          : { effect: "sent", externalId: "run-123" };
      },
      async reconcile() {
        reconciliationCount += 1;
        return foundReconciliation();
      },
    };
    const application = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        provider,
        {
          async resolve() {
            return "runtime-only-github-token";
          },
        },
        () => now,
      ),
    );

    application.ingestReceipt(makeReceipt("receipt-1"));
    const first = await application.runNextAction();
    now = new Date(now.getTime() + 10);
    const second = await application.runNextAction();

    expect(first?.status).toBe("retrying");
    expect(first?.externalEffect).toBe("not-sent");
    expect(second?.status).toBe("succeeded");
    expect(dispatchCount).toBe(2);
    expect(reconciliationCount).toBe(0);

    application.close();
  });

  test("reconciles an uncertain dispatch after restart instead of blindly redispatching", async () => {
    const databasePath = await makeTemporaryDatabase();
    const reconciliationResponses: GitHubWorkflowReconciliationResponse[] = [
      { status: "unknown", externalId: undefined },
      foundReconciliation("run-after-restart"),
    ];
    let dispatchCount = 0;
    const provider: GitHubWorkflowProvider = {
      async getWorkflow() {
        return { exists: true };
      },
      async dispatch() {
        dispatchCount += 1;
        return {
          effect: "unknown",
          externalId: "run-after-uncertain-dispatch",
        };
      },
      async reconcile() {
        return (
          reconciliationResponses.shift() ?? {
            status: "unknown",
            externalId: undefined,
          }
        );
      },
    };
    const secretResolver: SecretResolver = {
      async resolve() {
        return "runtime-only-github-token";
      },
    };
    const firstApplication = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        provider,
        secretResolver,
        () => new Date("2026-09-13T12:01:00.000Z"),
      ),
    );

    firstApplication.ingestReceipt(makeReceipt("receipt-1"));
    const first = await firstApplication.runNextAction();
    expect(firstApplication.inspect().actions[0]?.lastExternalEffect).toBe(
      "unknown",
    );
    firstApplication.close();

    const secondApplication = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        provider,
        secretResolver,
        () => new Date("2026-09-13T12:02:00.000Z"),
      ),
    );
    const second = await secondApplication.runNextAction();
    const snapshot = secondApplication.inspect();

    expect(first?.status).toBe("retrying");
    expect(first?.externalEffect).toBe("unknown");
    expect(second?.status).toBe("succeeded");
    expect(dispatchCount).toBe(1);
    expect(snapshot.actions[0]?.outcome?.externalId).toBe("run-after-restart");

    secondApplication.close();
  });

  test("keeps provider credential and uncertain errors out of durable evidence", async () => {
    const databasePath = await makeTemporaryDatabase();
    const provider: GitHubWorkflowProvider = {
      async getWorkflow() {
        return { exists: true };
      },
      async dispatch() {
        throw new GitHubWorkflowProviderError(
          "unavailable",
          "transport failed after transmission",
        );
      },
      async reconcile() {
        return { status: "unknown", externalId: undefined };
      },
    };
    const application = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        provider,
        {
          async resolve() {
            return "runtime-only-github-token";
          },
        },
        () => new Date("2026-09-13T12:01:00.000Z"),
      ),
    );

    application.ingestReceipt(makeReceipt("receipt-1"));
    await application.runNextAction();
    const snapshot = application.inspect();
    const serialized = JSON.stringify(snapshot);

    expect(serialized).not.toContain("runtime-only-github-token");
    expect(serialized).not.toContain("transport failed after transmission");
    expect(serialized).toContain("unknown");

    application.close();
  });

  test("does not dispatch a duplicate plan when the event is reprocessed", async () => {
    const databasePath = await makeTemporaryDatabase();
    let dispatchCount = 0;
    const provider: GitHubWorkflowProvider = {
      async getWorkflow() {
        return { exists: true };
      },
      async dispatch() {
        dispatchCount += 1;
        return { effect: "sent", externalId: "run-123" };
      },
      async reconcile() {
        return { status: "unknown", externalId: undefined };
      },
    };
    const application = new ConduitApplication(
      makeConfig(),
      makeOptions(
        databasePath,
        provider,
        {
          async resolve() {
            return "runtime-only-github-token";
          },
        },
        () => new Date("2026-09-13T12:01:00.000Z"),
      ),
    );

    application.ingestReceipt(makeReceipt("receipt-1"));
    await application.runNextAction();
    const duplicate = application.ingestReceipt(makeReceipt("receipt-2"));
    const runs = await application.runPendingActions();

    expect(duplicate.canonicalEventCreated).toBe(false);
    expect(duplicate.plannedActionIds).toEqual([]);
    expect(runs).toEqual([]);
    expect(dispatchCount).toBe(1);

    application.close();
  });
});
