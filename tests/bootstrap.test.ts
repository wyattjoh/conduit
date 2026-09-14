import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { runCli } from "../src/cli.ts";
import {
  ConduitApplication,
  ConfigValidationError,
  EventLedger,
  GitHubProviderError,
  ReceiptValidationError,
  RecordingActionExecutor,
  canonicalEventKey,
  parseConfig,
  parseSourceReceipt,
  type ActionExecutionRequest,
  type ActionExecutor,
  type ConduitConfig,
  type GitHubPollRequest,
  type GitHubPollResponse,
  type GitHubSourceProvider,
  type PollTimer,
  type SourceCursor,
  type SourcePollError,
  type SourceReceipt,
} from "../src/index.ts";

const temporaryDirectories: string[] = [];

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise: Deferred<T>["resolve"] = () => undefined;
  let rejectPromise: Deferred<T>["reject"] = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve: resolvePromise,
    reject: rejectPromise,
  };
}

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

function makeGitHubConfig(
  overrides: Record<string, unknown> = {},
): ConduitConfig {
  return parseConfig({
    version: 1,
    secrets: [{ name: "github-token" }],
    sources: [
      {
        id: "github-upstream",
        provider: "github",
        repository: "example/devenv-agents",
        ref: "refs/heads/main",
        observationModes: ["poll"],
        secretRef: "github-token",
      },
    ],
    routes: [
      {
        id: "record-green",
        sourceId: "github-upstream",
        predicate: { state: "green" },
        actionIds: ["record-revision"],
      },
    ],
    actions: [
      {
        id: "record-revision",
        kind: "record",
        label: "recorded upstream revision",
      },
    ],
    ...overrides,
  });
}

function makeGitHubPollResponse(
  sha: string,
  checkSha = sha,
  conclusion: GitHubPollResponse["checkRuns"][number]["conclusion"] = "success",
): GitHubPollResponse {
  return {
    status: "changed",
    sha,
    requiredChecks: ["build"],
    checkRuns: [
      {
        name: "build",
        sha: checkSha,
        status: conclusion === "success" ? "completed" : "in_progress",
        conclusion,
      },
    ],
    etag: `"${sha}"`,
    lastModified: "2026-09-13T12:00:00.000Z",
    providerCursor: sha,
    observedAt: "2026-09-13T12:00:00.000Z",
    deliveryId: undefined,
  };
}

function makeOptions(
  databasePath: string,
  executor: ActionExecutor,
  now: () => Date,
  leaseDurationMs = 1_000,
  githubProvider: GitHubSourceProvider | undefined = undefined,
) {
  return {
    databasePath,
    executor,
    now,
    leaseDurationMs,
    maxAttempts: 3,
    retryBaseDelayMs: 10,
    maxOutcomeBytes: 512,
    githubProvider,
    githubWorkflowProvider: undefined,
    forgejoWorkflowProvider: undefined,
    leaseTimer: undefined,
    secretResolver: undefined,
    forgejoSecretResolver: undefined,
    hostReconciliation: undefined,
    acquireProcessLease: true,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(async (directory) => rm(directory, { recursive: true })),
  );
});

describe("github polling", () => {
  test("rejects cursor writes from a stale process lease owner", async () => {
    const databasePath = await makeTemporaryDatabase();
    const initialTime = new Date("2026-09-13T12:00:00.000Z");
    const staleCursor: SourceCursor = {
      sourceId: "github-upstream",
      provider: "github",
      repository: "example/devenv-agents",
      ref: "refs/heads/main",
      providerCursor: "cursor-1",
      headSha: "sha-1",
      etag: "etag-1",
      lastModified: "modified-1",
      lastSuccessfulPollAt: initialTime.toISOString(),
      lastPolledAt: initialTime.toISOString(),
      lastError: undefined,
    };
    const notModifiedCursor: SourceCursor = {
      ...staleCursor,
      providerCursor: "cursor-2",
      lastPolledAt: "2026-09-13T12:00:31.000Z",
    };
    const pollError: SourcePollError = {
      kind: "unavailable",
      message: "provider unavailable",
      retryable: true,
      statusCode: 503,
      occurredAt: "2026-09-13T12:00:32.000Z",
    };
    const errorCursor: SourceCursor = {
      ...staleCursor,
      lastPolledAt: "2026-09-13T12:00:32.000Z",
      lastError: pollError,
    };
    const staleLedger = new EventLedger(databasePath, () => initialTime);
    staleLedger.recordSourceCursor(staleCursor);

    const replacementTime = new Date(initialTime.getTime() + 31_000);
    const replacementLedger = new EventLedger(
      databasePath,
      () => replacementTime,
    );

    expect(() => staleLedger.recordSourceCursor(notModifiedCursor)).toThrow(
      "process lease was lost",
    );
    expect(() => staleLedger.recordSourceCursor(errorCursor)).toThrow(
      "process lease was lost",
    );
    staleLedger.close();

    expect(replacementLedger.getSourceCursor("github-upstream")).toEqual(
      staleCursor,
    );
    replacementLedger.recordSourceCursor(notModifiedCursor);
    expect(
      replacementLedger.getSourceCursor("github-upstream")?.providerCursor,
    ).toBe("cursor-2");
    replacementLedger.close();
  });

  test("polls the configured main revision and records a green event", async () => {
    const databasePath = await makeTemporaryDatabase();
    const requests: GitHubPollRequest[] = [];
    const provider: GitHubSourceProvider = {
      async poll(request) {
        requests.push(request);
        return makeGitHubPollResponse("def456");
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );

    const result = await application.pollGitHubSource("github-upstream");
    const snapshot = application.inspect();

    expect(result.status).toBe("green");
    expect(result.ingestion?.canonicalEventCreated).toBe(true);
    expect(snapshot.receipts).toHaveLength(1);
    expect(snapshot.events[0]?.sha).toBe("def456");
    expect(snapshot.actions).toHaveLength(1);
    expect(snapshot.sourceCursors[0]?.headSha).toBe("def456");
    expect(snapshot.sourceCursors[0]?.lastError).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.source.repository).toBe("example/devenv-agents");
    expect(requests[0]?.source.ref).toBe("refs/heads/main");
    expect(requests[0]?.cursor).toBeUndefined();

    application.close();
  });

  test("does not plan pending or failing revisions until a later poll turns green", async () => {
    const databasePath = await makeTemporaryDatabase();
    const responses: GitHubPollResponse[] = [
      {
        ...makeGitHubPollResponse("def456"),
        checkRuns: [
          {
            name: "build",
            sha: "def456",
            status: "in_progress",
            conclusion: undefined,
          },
        ],
      },
      {
        ...makeGitHubPollResponse("def456"),
        checkRuns: [
          {
            name: "build",
            sha: "def456",
            status: "completed",
            conclusion: "failure",
          },
        ],
      },
      makeGitHubPollResponse("def456"),
    ];
    const provider: GitHubSourceProvider = {
      async poll() {
        const response = responses.shift();
        if (response === undefined) {
          throw new Error("unexpected poll");
        }
        return response;
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );

    const pending = await application.pollGitHubSource("github-upstream");
    const failing = await application.pollGitHubSource("github-upstream");
    const green = await application.pollGitHubSource("github-upstream");
    const snapshot = application.inspect();

    expect(pending.status).toBe("not-green");
    expect(pending.ingestion?.plannedActionIds).toEqual([]);
    expect(failing.status).toBe("not-green");
    expect(failing.ingestion?.plannedActionIds).toEqual([]);
    expect(green.status).toBe("green");
    expect(green.ingestion?.canonicalEventCreated).toBe(true);
    expect(snapshot.receipts).toHaveLength(3);
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.actions).toHaveLength(1);

    application.close();
  });

  test("requires successful checks for the exact revision", async () => {
    const databasePath = await makeTemporaryDatabase();
    const responses = [
      makeGitHubPollResponse("def456", "oldsha"),
      makeGitHubPollResponse("def456"),
    ];
    const provider: GitHubSourceProvider = {
      async poll() {
        const response = responses.shift();
        if (response === undefined) {
          throw new Error("unexpected poll");
        }
        return response;
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );

    const first = await application.pollGitHubSource("github-upstream");
    const second = await application.pollGitHubSource("github-upstream");
    const snapshot = application.inspect();

    expect(first.status).toBe("not-green");
    expect(first.ingestion?.canonicalEventCreated).toBe(false);
    expect(second.status).toBe("green");
    expect(second.ingestion?.canonicalEventCreated).toBe(true);
    expect(snapshot.receipts).toHaveLength(2);
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.actions).toHaveLength(1);

    application.close();
  });

  test("fails closed when exact required checks have conflicting runs", async () => {
    const databasePath = await makeTemporaryDatabase();
    const provider: GitHubSourceProvider = {
      async poll() {
        return {
          ...makeGitHubPollResponse("def456"),
          checkRuns: [
            {
              name: "build",
              sha: "def456",
              status: "completed",
              conclusion: "success",
            },
            {
              name: "build",
              sha: "def456",
              status: "pending",
              conclusion: undefined,
            },
          ],
        };
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );

    const result = await application.pollGitHubSource("github-upstream");
    const snapshot = application.inspect();

    expect(result.status).toBe("not-green");
    expect(result.ingestion?.plannedActionIds).toEqual([]);
    expect(snapshot.events).toEqual([]);
    expect(snapshot.actions).toEqual([]);

    application.close();
  });

  test("deduplicates repeated changed green observations", async () => {
    const databasePath = await makeTemporaryDatabase();
    const provider: GitHubSourceProvider = {
      async poll() {
        return makeGitHubPollResponse("def456");
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );

    const first = await application.pollGitHubSource("github-upstream");
    const second = await application.pollGitHubSource("github-upstream");
    const snapshot = application.inspect();

    expect(first.status).toBe("green");
    expect(second.status).toBe("green");
    expect(second.ingestion?.canonicalEventCreated).toBe(false);
    expect(second.ingestion?.plannedActionIds).toEqual([]);
    expect(snapshot.receipts).toHaveLength(2);
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.actions).toHaveLength(1);

    application.close();
  });

  test("serializes same-source polls and passes the persisted cursor forward", async () => {
    const databasePath = await makeTemporaryDatabase();
    const firstResponse = deferred<GitHubPollResponse>();
    const secondResponse = deferred<GitHubPollResponse>();
    const secondEntered = deferred<void>();
    const requests: GitHubPollRequest[] = [];
    const provider: GitHubSourceProvider = {
      async poll(request) {
        requests.push(request);
        if (requests.length === 1) {
          return firstResponse.promise;
        }
        secondEntered.resolve(undefined);
        return secondResponse.promise;
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );

    const firstPoll = application.pollGitHubSource("github-upstream");
    await Promise.resolve();
    const secondPoll = application.pollGitHubSource("github-upstream");
    await Promise.resolve();

    expect(requests).toHaveLength(1);
    firstResponse.resolve(makeGitHubPollResponse("first-sha"));
    await firstPoll;
    await secondEntered.promise;
    expect(requests[1]?.cursor?.providerCursor).toBe("first-sha");

    secondResponse.resolve(makeGitHubPollResponse("second-sha"));
    await secondPoll;
    expect(application.inspect().sourceCursors[0]?.headSha).toBe("second-sha");

    application.close();
  });

  test("continues same-source polling after a provider rejection", async () => {
    const databasePath = await makeTemporaryDatabase();
    let pollCount = 0;
    const provider: GitHubSourceProvider = {
      async poll() {
        pollCount += 1;
        if (pollCount === 1) {
          throw new GitHubProviderError(
            "rate-limited",
            "provider unavailable",
            429,
          );
        }
        return makeGitHubPollResponse("second-sha");
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );

    const firstPoll = application.pollGitHubSource("github-upstream");
    const secondPoll = application.pollGitHubSource("github-upstream");

    expect((await firstPoll).status).toBe("error");
    expect((await secondPoll).status).toBe("green");
    expect(pollCount).toBe(2);

    application.close();
  });

  test("uses a successful cursor for conditional polling and deduplicates unchanged green revisions", async () => {
    const databasePath = await makeTemporaryDatabase();
    const requests: Array<Parameters<GitHubSourceProvider["poll"]>[0]> = [];
    const provider: GitHubSourceProvider = {
      async poll(request) {
        requests.push(request);
        if (requests.length === 1) {
          return makeGitHubPollResponse("def456");
        }
        return {
          status: "not-modified",
          sha: undefined,
          requiredChecks: [],
          checkRuns: [],
          etag: request.cursor?.etag,
          lastModified: request.cursor?.lastModified,
          providerCursor: request.cursor?.providerCursor,
          observedAt: undefined,
          deliveryId: undefined,
        };
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );

    const first = await application.pollGitHubSource("github-upstream");
    const second = await application.pollGitHubSource("github-upstream");
    const snapshot = application.inspect();

    expect(first.status).toBe("green");
    expect(second.status).toBe("not-modified");
    expect(second.ingestion).toBeUndefined();
    expect(snapshot.receipts).toHaveLength(1);
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.actions).toHaveLength(1);
    expect(requests[1]?.cursor?.etag).toBe('"def456"');
    expect(snapshot.sourceCursors[0]?.lastPolledAt).toBe(
      "2026-09-13T12:01:00.000Z",
    );

    application.close();
  });

  test("restores the successful cursor after an application restart", async () => {
    const databasePath = await makeTemporaryDatabase();
    const firstApplication = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        {
          async poll() {
            return makeGitHubPollResponse("def456");
          },
        },
      ),
    );
    await firstApplication.pollGitHubSource("github-upstream");
    firstApplication.close();

    let restoredCursor: GitHubPollRequest["cursor"];
    const secondApplication = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:02:00.000Z"),
        1_000,
        {
          async poll(request) {
            restoredCursor = request.cursor;
            return {
              status: "not-modified",
              sha: undefined,
              requiredChecks: [],
              checkRuns: [],
              etag: request.cursor?.etag,
              lastModified: request.cursor?.lastModified,
              providerCursor: request.cursor?.providerCursor,
              observedAt: undefined,
              deliveryId: undefined,
            };
          },
        },
      ),
    );

    const result = await secondApplication.pollGitHubSource("github-upstream");

    expect(result.status).toBe("not-modified");
    expect(restoredCursor?.headSha).toBe("def456");
    expect(restoredCursor?.providerCursor).toBe("def456");
    expect(restoredCursor?.etag).toBe('"def456"');

    secondApplication.close();
  });

  test("polls only due GitHub sources while allowing an immediate poll", async () => {
    const databasePath = await makeTemporaryDatabase();
    let now = new Date("2026-09-13T12:01:00.000Z");
    let pollCount = 0;
    const provider: GitHubSourceProvider = {
      async poll() {
        pollCount += 1;
        return makeGitHubPollResponse(pollCount === 1 ? "def456" : "ghi789");
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => now,
        1_000,
        provider,
      ),
    );

    const first = await application.pollDueSources();
    const immediately = await application.pollDueSources();
    now = new Date(now.getTime() + 300_000);
    const afterInterval = await application.pollDueSources();
    const immediateManual =
      await application.pollGitHubSource("github-upstream");

    expect(first).toHaveLength(1);
    expect(first[0]?.status).toBe("green");
    expect(immediately).toEqual([]);
    expect(afterInterval).toHaveLength(1);
    expect(afterInterval[0]?.sha).toBe("ghi789");
    expect(immediateManual.status).toBe("green");
    expect(pollCount).toBe(3);

    application.close();
  });

  test("force-polls every configured source without reusing due cursors", async () => {
    const databasePath = await makeTemporaryDatabase();
    const requests: GitHubPollRequest[] = [];
    let responseNumber = 0;
    const provider: GitHubSourceProvider = {
      async poll(request) {
        requests.push(request);
        responseNumber += 1;
        return makeGitHubPollResponse(`sha${responseNumber}`);
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig({
        sources: [
          {
            id: "github-upstream",
            provider: "github",
            repository: "example/devenv-agents",
            ref: "refs/heads/main",
            observationModes: ["poll"],
            pollIntervalMs: 300_000,
            secretRef: "github-token",
          },
          {
            id: "github-secondary",
            provider: "github",
            repository: "example/secondary",
            ref: "refs/heads/main",
            observationModes: ["poll"],
            pollIntervalMs: 300_000,
            secretRef: "github-token",
          },
        ],
      }),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );

    await application.pollDueSources();
    const due = await application.pollDueSources();
    const forced = await application.pollAllGitHubSources();

    expect(due).toHaveLength(0);
    expect(forced).toHaveLength(2);
    expect(requests).toHaveLength(4);
    expect(requests[0]?.cursor).toBeUndefined();
    expect(requests[1]?.cursor).toBeUndefined();
    expect(requests[2]?.cursor).toBeUndefined();
    expect(requests[3]?.cursor).toBeUndefined();

    application.close();
  });

  test("starts and stops a recurring polling timer at the configured interval", async () => {
    const databasePath = await makeTemporaryDatabase();
    const provider: GitHubSourceProvider = {
      async poll() {
        return makeGitHubPollResponse("def456");
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );
    await application.pollDueSources();

    let scheduledInterval: number | undefined;
    let clearedHandle: unknown;
    const timer: PollTimer = {
      setInterval(_callback, intervalMs) {
        scheduledInterval = intervalMs;
        return "poll-timer";
      },
      clearInterval(handle) {
        clearedHandle = handle;
      },
    };

    const handle = application.startPolling(timer);
    const firstStop = handle.stop();
    const secondStop = handle.stop();
    expect(secondStop).toBe(firstStop);
    await firstStop;

    expect(scheduledInterval).toBe(300_000);
    expect(clearedHandle).toBe("poll-timer");

    application.close();
  });

  test("drains an in-flight scheduled poll before stopping", async () => {
    const databasePath = await makeTemporaryDatabase();
    const providerResponse = deferred<GitHubPollResponse>();
    const pollEntered = deferred<void>();
    const provider: GitHubSourceProvider = {
      async poll() {
        pollEntered.resolve(undefined);
        return providerResponse.promise;
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );
    let scheduledCallback: (() => void) | undefined;
    let clearedHandle: unknown;
    const timer: PollTimer = {
      setInterval(callback) {
        scheduledCallback = callback;
        return "poll-timer";
      },
      clearInterval(handle) {
        clearedHandle = handle;
      },
    };

    const polling = application.startPolling(timer);
    await pollEntered.promise;
    const stopping = polling.stop();
    let stopSettled = false;
    void stopping.then(() => {
      stopSettled = true;
    });
    await Promise.resolve();

    expect(stopSettled).toBe(false);
    expect(clearedHandle).toBe("poll-timer");
    expect(scheduledCallback).toBeDefined();

    providerResponse.resolve(makeGitHubPollResponse("def456"));
    await stopping;
    expect(application.inspect().sourceCursors[0]?.headSha).toBe("def456");

    application.close();
  });

  test("exposes immediate and due polling through the injected CLI boundary", async () => {
    const databasePath = await makeTemporaryDatabase();
    const configPath = join(dirname(databasePath), "github-poll.json");
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        secrets: [],
        sources: [
          {
            id: "github-upstream",
            provider: "github",
            repository: "example/devenv-agents",
            ref: "refs/heads/main",
            observationModes: ["poll"],
          },
        ],
        routes: [
          {
            id: "record-green",
            sourceId: "github-upstream",
            predicate: { state: "green" },
            actionIds: ["record-revision"],
          },
        ],
        actions: [
          {
            id: "record-revision",
            kind: "record",
            label: "recorded upstream revision",
          },
        ],
      }),
    );
    const requests: GitHubPollRequest[] = [];
    const provider: GitHubSourceProvider = {
      async poll(request) {
        requests.push(request);
        return makeGitHubPollResponse(
          requests.length === 1 ? "def456" : "ghi789",
        );
      },
    };

    const exitCode = await runCli(
      [
        "poll",
        "--config",
        configPath,
        "--database",
        databasePath,
        "--source",
        "github-upstream",
      ],
      {
        githubProvider: provider,
        githubWorkflowProvider: undefined,
        forgejoWorkflowProvider: undefined,
        secretResolver: undefined,
        forgejoSecretResolver: undefined,
        hostReconciliation: undefined,
      },
    );
    const forceExitCode = await runCli(
      [
        "poll",
        "--config",
        configPath,
        "--database",
        databasePath,
        "--force-all",
      ],
      {
        githubProvider: provider,
        githubWorkflowProvider: undefined,
        forgejoWorkflowProvider: undefined,
        secretResolver: undefined,
        forgejoSecretResolver: undefined,
        hostReconciliation: undefined,
      },
    );
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
      ),
    );

    expect(exitCode).toBe(0);
    expect(forceExitCode).toBe(0);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.cursor).toBeUndefined();
    expect(application.inspect().events).toHaveLength(2);
    application.close();
  });

  test("classifies provider errors without replacing the last successful cursor", async () => {
    const databasePath = await makeTemporaryDatabase();
    let pollCount = 0;
    const provider: GitHubSourceProvider = {
      async poll() {
        pollCount += 1;
        if (pollCount === 1) {
          return makeGitHubPollResponse("def456");
        }
        throw new GitHubProviderError(
          "rate-limited",
          `GitHub rate limit token=secret ${"x".repeat(1_000)}`,
          429,
        );
      },
    };
    const application = new ConduitApplication(
      makeGitHubConfig(),
      makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => new Date("2026-09-13T12:01:00.000Z"),
        1_000,
        provider,
      ),
    );

    await application.pollGitHubSource("github-upstream");
    const failed = await application.pollGitHubSource("github-upstream");
    const snapshot = application.inspect();
    const cursor = snapshot.sourceCursors[0];

    expect(failed.status).toBe("error");
    expect(failed.error?.kind).toBe("rate-limited");
    expect(failed.error?.retryable).toBe(true);
    expect(cursor?.headSha).toBe("def456");
    expect(cursor?.hasProviderCursor).toBe(true);
    expect(cursor?.lastError?.statusCode).toBe(429);
    expect(cursor?.lastError?.message).toBe(
      "GitHub provider rate-limited failure (HTTP 429)",
    );
    expect(cursor?.lastError?.message).not.toContain("secret");
    expect(
      Buffer.byteLength(cursor?.lastError?.message ?? "", "utf8"),
    ).toBeLessThanOrEqual(512);

    application.close();
  });
});

describe("configuration", () => {
  test("defaults GitHub polling to five minutes", () => {
    const config = makeGitHubConfig();

    expect(config.sources[0]?.pollIntervalMs).toBe(300_000);
  });

  test("rejects a GitHub source without polling and invalid poll intervals", () => {
    expect(() =>
      makeGitHubConfig({
        sources: [
          {
            id: "github-upstream",
            provider: "github",
            repository: "example/devenv-agents",
            ref: "refs/heads/main",
            observationModes: ["synthetic"],
            pollIntervalMs: 0,
            secretRef: "github-token",
          },
        ],
      }),
    ).toThrow(ConfigValidationError);

    expect(() =>
      makeConfig({
        sources: [
          {
            id: "upstream",
            provider: "synthetic",
            repository: "example/devenv-agents",
            ref: "refs/heads/main",
            observationModes: ["synthetic", "poll"],
            pollIntervalMs: 1_000,
            secretRef: "synthetic-token",
          },
        ],
      }),
    ).toThrow(ConfigValidationError);
  });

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
          externalEffect: "sent",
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
          externalEffect: "sent",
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
    expect(
      snapshot.actions[0]?.attemptHistory.map((attempt) => attempt.status),
    ).toEqual(["expired", "succeeded"]);
    expect(snapshot.actions[0]?.attemptHistory[0]?.externalEffect).toBe(
      "unknown",
    );
    expect(claim?.leaseId).toBeTruthy();

    restartedApplication.close();
  });

  test("blocks an exhausted expired lease instead of retrying after restart", async () => {
    const databasePath = await makeTemporaryDatabase();
    let now = new Date("2026-09-13T12:00:00.000Z");
    const firstApplication = new ConduitApplication(makeConfig(), {
      ...makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => now,
        50,
      ),
      maxAttempts: 1,
    });

    firstApplication.ingestReceipt(makeReceipt("receipt-exhausted"));
    expect(firstApplication.claimNextAction()).toBeDefined();
    firstApplication.close();

    now = new Date("2026-09-13T12:01:00.000Z");
    const restartedApplication = new ConduitApplication(makeConfig(), {
      ...makeOptions(
        databasePath,
        new RecordingActionExecutor(),
        () => now,
        50,
      ),
      maxAttempts: 1,
    });

    const snapshot = restartedApplication.inspect();
    const action = snapshot.actions[0];
    expect(action?.status).toBe("blocked");
    expect(action?.attempts).toBe(1);
    expect(action?.attemptHistory).toHaveLength(1);
    expect(action?.attemptHistory[0]?.status).toBe("expired");
    expect(action?.outcome?.evidence).toEqual({
      attemptNumber: 1,
      reason: "execution-lease-expired",
    });
    expect(await restartedApplication.runPendingActions()).toEqual([]);

    restartedApplication.close();
  });
});
