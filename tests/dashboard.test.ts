import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test } from "bun:test";
import {
  ConduitApplication,
  createDashboardLifecycleLogger,
  createDashboardRequestHandler,
  defaultDashboardServerOptions,
  parseConfig,
  projectDashboard,
  serveDashboard,
  validateDashboardHost,
  type ActionExecutor,
  type ConduitConfig,
  type DashboardHandlerOptions,
  type DashboardLifecycleLogRecord,
  type GitHubPollResponse,
} from "../src/index.ts";
import { DashboardApp, DashboardContent } from "../src/dashboard-client.tsx";
import { runCli } from "../src/cli.ts";

const temporaryDirectories: string[] = [];

async function makeTemporaryDatabase(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "conduit-dashboard-test-"));
  temporaryDirectories.push(directory);
  return join(directory, "conduit.sqlite");
}

function makeClock(start = "2026-09-13T12:00:00.000Z") {
  let current = new Date(start);
  return {
    now: () => new Date(current),
    advance(milliseconds: number): void {
      current = new Date(current.getTime() + milliseconds);
    },
  };
}

function dashboardOptions(
  now: () => Date,
  overrides: Partial<DashboardHandlerOptions> = {},
): DashboardHandlerOptions {
  return {
    now,
    relay: undefined,
    logger: undefined,
    historyLimit: undefined,
    dashboardScript: "console.log('dashboard');",
    ...overrides,
  };
}

function makeSensitiveConfig(): ConduitConfig {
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
        secretRef: "github-token",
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
    targets: [
      {
        id: "consumer",
        provider: "github",
        repository: "example/consumer",
        checkoutPath: "/srv/consumer",
        defaultBranch: "main",
        remote: "origin",
        warmupOperation: "project-update",
        herdrSession: "consumer",
        secretRef: "github-token",
      },
    ],
    actions: [
      {
        id: "dispatch-update",
        kind: "workflow-dispatch",
        label: "update consumer",
        provider: "github",
        repository: "example/consumer",
        workflow: "update-agents.yml",
        ref: "main",
        inputs: {
          upstreamRevision: "${" + "event.sha}",
          token: "runtime-secret-value",
          credentialPath: "/run/secrets/github-token",
          secretRef: "runtime-secret-reference",
        },
        secretRef: "github-token",
      },
      {
        id: "record-update",
        kind: "record",
        label: "record update",
        maxOutcomeBytes: 2_048,
      },
    ],
  });
}

function makeReceipt() {
  return {
    receiptId: "receipt-dashboard",
    deliveryId: "delivery-dashboard",
    sourceId: "upstream",
    provider: "synthetic" as const,
    repository: "example/devenv-agents",
    ref: "refs/heads/main",
    sha: "abc123",
    state: "green" as const,
    observedAt: "2026-09-13T12:00:00.000Z",
    payload: {
      source: "test",
      description: "safe receipt /run/credentials/conduit/github",
      token: "receipt-secret-value",
      credentialPath: "/run/secrets/receipt-token",
      secretRef: "receipt-secret-reference",
    },
  };
}

function makeGitHubConfig(): ConduitConfig {
  return parseConfig({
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
    routes: [],
    actions: [],
  });
}

function makeGreenPollResponse(sha = "abc123"): GitHubPollResponse {
  return {
    status: "changed",
    sha,
    requiredChecks: ["build"],
    checkRuns: [
      {
        name: "build",
        sha,
        status: "completed",
        conclusion: "success",
      },
    ],
    etag: undefined,
    lastModified: undefined,
    providerCursor: sha,
    observedAt: "2026-09-13T12:00:00.000Z",
    deliveryId: "poll-delivery",
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(async (directory) => rm(directory, { recursive: true })),
  );
});

describe("dashboard read model", () => {
  test("projects effective configuration and the event lifecycle with safe correlation data", async () => {
    const databasePath = await makeTemporaryDatabase();
    const clock = makeClock();
    const executor: ActionExecutor = {
      async execute() {
        return {
          status: "succeeded",
          summary: "workflow completed",
          evidence: {
            token: "outcome-secret-value",
            filePath: "/run/secrets/outcome-token",
            secretRef: "outcome-secret-reference",
            result: "green",
            description: "safe result /run/credentials/conduit/github",
          },
          externalId: "run-123",
          externalEffect: "sent",
        };
      },
    };
    const application = new ConduitApplication(makeSensitiveConfig(), {
      databasePath,
      executor,
      githubProvider: undefined,
      githubWorkflowProvider: undefined,
      forgejoWorkflowProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      now: clock.now,
      leaseTimer: undefined,
      leaseDurationMs: 1_000,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      maxOutcomeBytes: 4_096,
      hostReconciliation: undefined,
      acquireProcessLease: true,
    });

    application.ingestReceipt(makeReceipt());
    await application.runNextAction();

    const logLines: string[] = [];
    const dashboard = projectDashboard(application.inspect(), {
      now: clock.now,
      relay: undefined,
      logger: createDashboardLifecycleLogger((line) => logLines.push(line)),
      historyLimit: undefined,
    });
    const serialized = JSON.stringify(dashboard);
    const lifecycleLog = JSON.parse(
      logLines[0] ?? "null",
    ) as DashboardLifecycleLogRecord | null;
    const rendered = renderToStaticMarkup(
      createElement(DashboardContent, { dashboard }),
    );
    const loading = renderToStaticMarkup(createElement(DashboardApp));
    const apiResponse = await createDashboardRequestHandler(
      application,
      dashboardOptions(clock.now),
    )(new Request("https://tailnet.invalid/api/dashboard"));
    const apiSerialized = await apiResponse.text();

    expect(dashboard.config.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(dashboard.config.secrets).toEqual([{ name: "github-token" }]);
    expect(dashboard.config.sources[0]?.secretRef).toBe("github-token");
    expect(dashboard.config.routes[0]?.id).toBe("dispatch-green");
    expect(dashboard.config.actions[0]?.secretRef).toBe("github-token");
    expect(dashboard.config.targets[0]).toMatchObject({
      id: "consumer",
      checkoutPath: "[redacted]/consumer",
      herdrSession: "consumer",
      secretRef: "github-token",
    });
    expect(dashboard.events[0]?.receiptCount).toBe(1);
    expect(dashboard.events[0]?.routeIds).toEqual(["dispatch-green"]);
    expect(dashboard.events[0]?.actionIds).toEqual(["dispatch-update"]);
    expect(dashboard.routeFanOut[0]?.actionIds).toEqual(["dispatch-update"]);
    expect(dashboard.actions[0]?.status).toBe("succeeded");
    expect(dashboard.actions[0]?.correlation).toEqual(
      expect.objectContaining({
        receiptId: "receipt-dashboard",
        eventKey: dashboard.events[0]?.eventKey,
        routeIds: ["dispatch-green"],
        actionId: "dispatch-update",
        planId: dashboard.actions[0]?.planId,
      }),
    );
    expect(dashboard.actions[0]?.externalRunId).toBe("run-123");
    expect(lifecycleLog?.correlation).toEqual(
      dashboard.actions[0]?.correlation,
    );
    expect(lifecycleLog?.externalRunId).toBe("run-123");
    expect(lifecycleLog).not.toHaveProperty("evidence");
    expect(rendered).toContain("dispatch-green");
    expect(rendered).toContain("update consumer");
    expect(rendered).toContain("dispatch-update");
    expect(rendered).toContain("record-update");
    expect(rendered).toContain("Max outcome bytes");
    expect(rendered).toContain("4096");
    expect(rendered).toContain("2048");
    expect(rendered).toContain("upstreamRevision");
    expect(rendered).not.toContain("runtime-secret-value");
    expect(rendered).not.toContain("/run/secrets/");
    expect(rendered).not.toContain("<style");
    expect(loading).toContain("Loading Conduit dashboard");
    expect(loading).not.toContain("<style");
    expect(dashboard.queue.depth).toBe(0);
    expect(dashboard.relay.state).toBe("empty");
    expect(dashboard.relay.lagMs).toBeNull();
    expect(apiResponse.status).toBe(200);
    expect(serialized).toContain("github-token");
    expect(serialized).not.toContain("runtime-secret-value");
    expect(serialized).not.toContain("receipt-secret-value");
    expect(serialized).not.toContain("outcome-secret-value");
    expect(serialized).not.toContain("/run/secrets/");
    expect(serialized).not.toContain("/run/credentials/");
    expect(apiSerialized).not.toContain("/run/credentials/");
    expect(serialized).not.toContain("/srv/consumer");
    expect(apiSerialized).not.toContain("/srv/consumer");
    expect(rendered).not.toContain("/srv/consumer");
    expect(serialized).toContain("safe receipt");
    expect(rendered).not.toContain("/run/credentials/");

    application.close();
  });

  test("projects partial retries and blocked action evidence as distinct states", async () => {
    const databasePath = await makeTemporaryDatabase();
    const clock = makeClock();
    let mode: "failed" | "blocked" = "failed";
    const application = new ConduitApplication(makeSensitiveConfig(), {
      databasePath,
      executor: {
        async execute() {
          return mode === "failed"
            ? {
                status: "failed" as const,
                summary: "temporary failure",
                evidence: undefined,
                externalId: undefined,
                externalEffect: "not-sent" as const,
              }
            : {
                status: "blocked" as const,
                summary: "operator blocked this action",
                evidence: { reason: "operator-blocked" },
                externalId: undefined,
                externalEffect: "not-sent" as const,
              };
        },
      },
      githubProvider: undefined,
      githubWorkflowProvider: undefined,
      forgejoWorkflowProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      now: clock.now,
      leaseTimer: undefined,
      leaseDurationMs: 1_000,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      maxOutcomeBytes: 4_096,
      hostReconciliation: undefined,
      acquireProcessLease: true,
    });

    application.ingestReceipt(makeReceipt());
    await application.runNextAction();
    const partial = projectDashboard(application.inspect(), {
      now: clock.now,
      relay: undefined,
      logger: undefined,
      historyLimit: undefined,
    });
    expect(partial.state).toBe("partial");
    expect(partial.queue.state).toBe("partial");
    expect(partial.queue.retrying).toBe(1);
    expect(partial.actions[0]?.retry.state).toBe("scheduled");

    mode = "blocked";
    clock.advance(10);
    await application.runNextAction();
    const blocked = projectDashboard(application.inspect(), {
      now: clock.now,
      relay: undefined,
      logger: undefined,
      historyLimit: undefined,
    });
    expect(blocked.state).toBe("blocked");
    expect(blocked.queue.state).toBe("blocked");
    expect(blocked.blockers[0]?.blocker?.reason).toBe("operator-blocked");

    application.close();
  });

  test("fails closed for public dashboard hosts at the server and CLI boundaries", async () => {
    expect(validateDashboardHost("localhost")).toBe("localhost");
    expect(validateDashboardHost("127.0.0.42")).toBe("127.0.0.42");
    expect(validateDashboardHost("::1")).toBe("::1");
    expect(validateDashboardHost("100.100.100.42")).toBe("100.100.100.42");
    expect(validateDashboardHost("fd7a:115c:a1e0::42")).toBe(
      "fd7a:115c:a1e0::42",
    );
    expect(validateDashboardHost("machine.tailnet.ts.net")).toBe(
      "machine.tailnet.ts.net",
    );

    for (const host of [
      "0.0.0.0",
      "::",
      "192.168.1.42",
      "8.8.8.8",
      "public.example.com",
      "machine.ts.net.evil.example",
    ]) {
      expect(() => validateDashboardHost(host)).toThrow();
    }

    const options = defaultDashboardServerOptions();
    const application = {
      inspect() {
        throw new Error("dashboard inspection should not be reached");
      },
    };
    expect(() =>
      serveDashboard(application, { ...options, host: "8.8.8.8" }),
    ).toThrow("Tailscale");

    const databasePath = await makeTemporaryDatabase();
    const configPath = databasePath.replace(/conduit\.sqlite$/, "config.json");
    const config = makeSensitiveConfig();
    await writeFile(
      configPath,
      JSON.stringify({
        version: config.version,
        secrets: config.secrets,
        sources: config.sources,
        routes: config.routes,
        actions: config.actions,
      }),
    );
    expect(
      await runCli([
        "dashboard",
        "--config",
        configPath,
        "--database",
        databasePath,
        "--host",
        "8.8.8.8",
      ]),
    ).toBe(1);
  });

  test("exposes only GET dashboard routes and does not inspect or mutate on rejected methods", async () => {
    const databasePath = await makeTemporaryDatabase();
    const clock = makeClock();
    const application = new ConduitApplication(makeSensitiveConfig(), {
      databasePath,
      executor: undefined,
      githubProvider: undefined,
      githubWorkflowProvider: undefined,
      forgejoWorkflowProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      hostReconciliation: undefined,
      now: clock.now,
      leaseTimer: undefined,
      leaseDurationMs: 1_000,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      maxOutcomeBytes: 4_096,
      acquireProcessLease: false,
    });
    let inspectCount = 0;
    const handler = createDashboardRequestHandler(
      {
        inspect() {
          inspectCount += 1;
          return application.inspect();
        },
      },
      dashboardOptions(clock.now),
    );

    const get = await handler(
      new Request("https://tailnet.invalid/api/dashboard"),
    );
    const getBody = (await get.json()) as Record<string, unknown>;
    expect(get.status).toBe(200);
    expect(get.headers.get("cache-control")).toBe("no-store");
    expect(getBody.config).toBeDefined();
    expect(inspectCount).toBe(1);

    const shell = await handler(new Request("https://tailnet.invalid/"));
    const shellMarkup = await shell.text();
    expect(shell.status).toBe(200);
    expect((shellMarkup.match(/<style>/g) ?? []).length).toBe(1);

    const post = await handler(
      new Request("https://tailnet.invalid/api/dashboard", {
        method: "POST",
        body: JSON.stringify({ action: "retry" }),
      }),
    );
    const retryPath = await handler(
      new Request("https://tailnet.invalid/api/actions/retry", {
        method: "POST",
      }),
    );
    expect(post.status).toBe(405);
    expect(retryPath.status).toBe(404);
    expect(post.headers.get("allow")).toBe("GET");
    expect(inspectCount).toBe(1);

    const script = await handler(
      new Request("https://tailnet.invalid/dashboard.js"),
    );
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain(
      "application/javascript",
    );
    expect(await script.text()).toContain("dashboard");

    const webhookPath = await handler(
      new Request("https://tailnet.invalid/webhooks/github", {
        method: "POST",
      }),
    );
    expect(webhookPath.status).toBe(404);
    expect(inspectCount).toBe(1);

    application.close();
  });

  test("distinguishes empty, stale, and failed source states without live providers", async () => {
    const emptyDatabasePath = await makeTemporaryDatabase();
    const emptyClock = makeClock();
    const emptyApplication = new ConduitApplication(makeGitHubConfig(), {
      databasePath: emptyDatabasePath,
      executor: undefined,
      githubProvider: undefined,
      githubWorkflowProvider: undefined,
      forgejoWorkflowProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      hostReconciliation: undefined,
      now: emptyClock.now,
      leaseTimer: undefined,
      leaseDurationMs: 1_000,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      maxOutcomeBytes: 4_096,
      acquireProcessLease: false,
    });
    const empty = projectDashboard(emptyApplication.inspect(), {
      now: emptyClock.now,
      relay: undefined,
      logger: undefined,
      historyLimit: undefined,
    });
    expect(empty.state).toBe("empty");
    expect(empty.sources[0]?.health.state).toBe("empty");
    expect(empty.config.schedules[0]).toEqual({
      id: "poll:github-upstream",
      sourceId: "github-upstream",
      mode: "poll",
      intervalMs: 300_000,
      enabled: true,
    });
    expect(empty.config.targets).toEqual([]);
    expect(empty.config.templates).toEqual([]);
    emptyApplication.close();

    const staleDatabasePath = await makeTemporaryDatabase();
    const staleClock = makeClock();
    const staleApplication = new ConduitApplication(makeGitHubConfig(), {
      databasePath: staleDatabasePath,
      executor: undefined,
      githubProvider: {
        async poll() {
          return makeGreenPollResponse();
        },
      },
      githubWorkflowProvider: undefined,
      forgejoWorkflowProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      hostReconciliation: undefined,
      now: staleClock.now,
      leaseTimer: undefined,
      leaseDurationMs: 1_000,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      maxOutcomeBytes: 4_096,
      acquireProcessLease: true,
    });
    await staleApplication.pollGitHubSource("github-upstream");
    staleClock.advance(301_000);
    const stale = projectDashboard(staleApplication.inspect(), {
      now: staleClock.now,
      relay: undefined,
      logger: undefined,
      historyLimit: undefined,
    });
    expect(stale.sources[0]?.health.state).toBe("stale");
    staleApplication.close();

    const failedDatabasePath = await makeTemporaryDatabase();
    const failedClock = makeClock();
    const failedApplication = new ConduitApplication(makeGitHubConfig(), {
      databasePath: failedDatabasePath,
      executor: undefined,
      githubProvider: {
        async poll() {
          throw new Error("provider unavailable");
        },
      },
      githubWorkflowProvider: undefined,
      forgejoWorkflowProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      hostReconciliation: undefined,
      now: failedClock.now,
      leaseTimer: undefined,
      leaseDurationMs: 1_000,
      maxAttempts: 3,
      retryBaseDelayMs: 10,
      maxOutcomeBytes: 4_096,
      acquireProcessLease: true,
    });
    await failedApplication.pollGitHubSource("github-upstream");
    const failed = projectDashboard(failedApplication.inspect(), {
      now: failedClock.now,
      relay: undefined,
      logger: undefined,
      historyLimit: undefined,
    });
    expect(failed.state).toBe("failed");
    expect(failed.sources[0]?.health.state).toBe("failed");
    expect(failed.sources[0]?.health.error?.kind).toBe("unknown");
    failedApplication.close();
  });
});
