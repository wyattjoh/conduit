import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "bun:test";
import {
  ConduitApplication,
  defaultReconciliationProcessRunner,
  parseConfig,
  type ConduitConfig,
  type ProcessInvocation,
  type PollTimer,
  type ProcessResult,
  type ProcessRunner,
  type ProjectOperation,
  type ProjectSessionRestarter,
  type RepositoryRevisionProvider,
} from "../src/index.ts";

const temporaryDirectories: string[] = [];

async function waitForFile(path: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${path}`);
    }
    await Bun.sleep(10);
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function writeMarkerExecutable(
  path: string,
  markerPath: string,
  exitCode = 17,
): void {
  writeFileSync(
    path,
    `#!/bin/sh
printf executed > ${shellQuote(markerPath)}
exit ${exitCode}
`,
    "utf8",
  );
  chmodSync(path, 0o755);
}

function runGit(cwd: string, args: readonly string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.toString() || result.stdout.toString()}`,
    );
  }
  return result.stdout.toString().trim();
}

function makeFixture(): {
  readonly root: string;
  readonly remote: string;
  readonly checkout: string;
  readonly seed: string;
  readonly initialSha: string;
  readonly approvedSha: string;
} {
  const root = mkdtempSync(join(tmpdir(), "conduit-reconciliation-test-"));
  temporaryDirectories.push(root);
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const checkout = join(root, "checkout");
  runGit(root, ["init", "--bare", "--initial-branch=main", remote]);
  runGit(root, ["init", seed]);
  runGit(seed, ["config", "user.email", "fixture@example.test"]);
  runGit(seed, ["config", "user.name", "Fixture"]);
  writeFileSync(join(seed, "README.md"), "initial\n", "utf8");
  runGit(seed, ["add", "README.md"]);
  runGit(seed, ["commit", "-m", "initial"]);
  runGit(seed, ["branch", "-M", "main"]);
  runGit(seed, ["remote", "add", "origin", remote]);
  runGit(seed, ["push", "origin", "main"]);
  runGit(root, ["clone", remote, checkout]);
  runGit(checkout, ["config", "user.email", "fixture@example.test"]);
  runGit(checkout, ["config", "user.name", "Fixture"]);
  const initialSha = runGit(checkout, ["rev-parse", "HEAD"]);
  writeFileSync(join(seed, "README.md"), "approved\n", "utf8");
  runGit(seed, ["add", "README.md"]);
  runGit(seed, ["commit", "-m", "approved"]);
  runGit(seed, ["push", "origin", "main"]);
  const approvedSha = runGit(seed, ["rev-parse", "HEAD"]);
  return { root, remote, checkout, seed, initialSha, approvedSha };
}

function makeProcessRunner(
  calls: ProcessInvocation[],
  mutate?: (invocation: ProcessInvocation) => void,
) {
  return {
    run(invocation: ProcessInvocation): ProcessResult {
      calls.push(invocation);
      mutate?.(invocation);
      const result = Bun.spawnSync([invocation.command, ...invocation.args], {
        cwd: invocation.cwd,
        ...(invocation.env === undefined ? {} : { env: invocation.env }),
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    },
  };
}

function makeDefaultProcessRunner(calls: ProcessInvocation[]): ProcessRunner {
  return {
    run(invocation) {
      calls.push(invocation);
      return defaultReconciliationProcessRunner.run(invocation);
    },
  };
}

function makeProjectOperation(
  warm: ProjectOperation["warm"] = async () => ({
    status: "succeeded",
    summary: "project warmed",
    evidence: undefined,
  }),
): ProjectOperation {
  return {
    inspect: async () => ({ status: "idle", reason: undefined }),
    warm,
  };
}

function makeConfig(
  checkoutPath: string,
  herdrSession: string | undefined = undefined,
  targetSecretRef: string | undefined = undefined,
  secretNames: readonly string[] = [],
): ConduitConfig {
  return parseConfig({
    version: 1,
    secrets: secretNames.map((name) => ({ name })),
    sources: [
      {
        id: "consumer",
        provider: "synthetic",
        repository: "example/consumer",
        ref: "refs/heads/main",
        observationModes: ["synthetic"],
      },
    ],
    routes: [
      {
        id: "reconcile-consumer",
        sourceId: "consumer",
        predicate: { state: "green" },
        actionIds: ["reconcile-consumer"],
      },
    ],
    actions: [
      {
        id: "reconcile-consumer",
        kind: "host-reconciliation",
        label: "reconcile consumer",
        targetId: "consumer",
      },
    ],
    targets: [
      {
        id: "consumer",
        provider: "github",
        repository: "example/consumer",
        checkoutPath,
        defaultBranch: "main",
        warmupOperation: "project-update",
        remote: "origin",
        ...(herdrSession === undefined ? {} : { herdrSession }),
        ...(targetSecretRef === undefined
          ? {}
          : { secretRef: targetSecretRef }),
      },
    ],
  });
}

function makeReceipt(sha: string) {
  return {
    receiptId: `receipt-${sha}`,
    deliveryId: undefined,
    sourceId: "consumer",
    provider: "synthetic" as const,
    repository: "example/consumer",
    ref: "refs/heads/main",
    sha,
    state: "green" as const,
    observedAt: "2026-09-14T12:00:00.000Z",
    payload: undefined,
  };
}

function makeProvider(
  sha: string,
  overrides: Record<string, unknown> = {},
): RepositoryRevisionProvider {
  return {
    async getRevision() {
      return {
        status: "found",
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
        ...overrides,
      };
    },
  };
}

function makeApplication(
  fixture: ReturnType<typeof makeFixture>,
  provider: RepositoryRevisionProvider,
  operation: ProjectOperation = makeProjectOperation(),
  calls: ProcessInvocation[] = [],
  options: {
    readonly databasePath?: string;
    readonly herdrSession?: string;
    readonly maxAttempts?: number;
    readonly now?: () => Date;
    readonly sessionRestarter?: ProjectSessionRestarter;
    readonly targetCheckoutPath?: string;
    readonly useDefaultProcessRunner?: boolean;
    readonly recordDefaultProcessRunner?: boolean;
    readonly processRunner?: ProcessRunner;
    readonly sshExecutable?: string;
    readonly leaseDurationMs?: number;
    readonly leaseTimer?: PollTimer;
    readonly acquireProcessLease?: boolean;
  } = {},
) {
  const config = makeConfig(
    options.targetCheckoutPath ?? fixture.checkout,
    options.herdrSession,
  );
  const application = new ConduitApplication(config, {
    databasePath: options.databasePath ?? ":memory:",
    executor: undefined,
    githubProvider: undefined,
    githubWorkflowProvider: undefined,
    forgejoWorkflowProvider: undefined,
    secretResolver: undefined,
    forgejoSecretResolver: undefined,
    now: options.now ?? (() => new Date("2026-09-14T12:00:00.000Z")),
    leaseTimer: options.leaseTimer,
    leaseDurationMs: options.leaseDurationMs ?? 1_000,
    maxAttempts: options.maxAttempts ?? 3,
    retryBaseDelayMs: 1,
    maxOutcomeBytes: 4_096,
    acquireProcessLease: options.acquireProcessLease ?? true,
    hostReconciliation: {
      githubRevisionProvider: provider,
      forgejoRevisionProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      projectOperations: new Map([["project-update", operation]]),
      sessionRestarter: options.sessionRestarter,
      processRunner: options.useDefaultProcessRunner
        ? options.recordDefaultProcessRunner
          ? makeDefaultProcessRunner(calls)
          : undefined
        : (options.processRunner ?? makeProcessRunner(calls)),
      fileSystem: undefined,
      sshExecutable: options.sshExecutable,
    },
  });
  return { application, config };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("host reconciliation", () => {
  test("validates target secret references against configured secret names", () => {
    const config = makeConfig("/srv/consumer", undefined, "github-token", [
      "github-token",
    ]);

    expect(config.targets[0]?.secretRef).toBe("github-token");
    expect(() =>
      makeConfig("/srv/consumer", undefined, "missing-token"),
    ).toThrow(/unknown secret/);
  });

  test("hard-stops an output-retaining process group before later mutation", async () => {
    const fixture = makeFixture();
    const calls: ProcessInvocation[] = [];
    const terminatedResults: ProcessResult[] = [];
    const immediateRunner = makeProcessRunner(calls);
    const processRunner: ProcessRunner = {
      run(invocation) {
        if (
          invocation.cwd === fixture.checkout &&
          invocation.args.includes("fetch")
        ) {
          calls.push(invocation);
          return Promise.resolve(
            defaultReconciliationProcessRunner.run({
              command: "sh",
              args: [
                "-c",
                "trap '' TERM; (trap '' TERM; while :; do sleep 1; done) & printf '%100000s' x; exit 0",
              ],
              cwd: invocation.cwd,
              env: undefined,
            }),
          ).then((result) => {
            terminatedResults.push(result);
            return result;
          });
        }
        return immediateRunner.run(invocation);
      },
    };
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
      { maxAttempts: 1, processRunner },
    );

    try {
      const startedAt = Date.now();
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(run?.status).toBe("failed");
      expect(terminatedResults).toHaveLength(1);
      expect(terminatedResults[0]?.exitCode).not.toBe(0);
      expect(
        Buffer.byteLength(terminatedResults[0]?.stdout ?? ""),
      ).toBeLessThanOrEqual(64 * 1024);
      expect(
        calls.some(
          ({ cwd, args }) => cwd === fixture.checkout && args.includes("merge"),
        ),
      ).toBe(false);
      expect(runGit(fixture.checkout, ["rev-parse", "HEAD"])).toBe(
        fixture.initialSha,
      );
    } finally {
      application.close();
    }
  });

  test("fast-forwards one clean checkout, warms it, and verifies no diff", async () => {
    const fixture = makeFixture();
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("succeeded");
      expect(run?.outcome).toMatchObject({
        status: "succeeded",
        evidence: {
          stage: "complete",
          changed: true,
          fastForwarded: true,
          warmed: true,
          postWarmClean: true,
          approvedRevision: fixture.approvedSha,
        },
      });
      expect(runGit(fixture.checkout, ["rev-parse", "HEAD"])).toBe(
        fixture.approvedSha,
      );
      expect(runGit(fixture.checkout, ["status", "--porcelain"])).toBe("");
      expect(
        calls.map(({ command, args }) => [command, ...args]),
      ).toContainEqual([
        "git",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "credential.helper=",
        "-c",
        "core.gitProxy=none",
        "-c",
        "ssh.variant=ssh",
        "-c",
        "http.sslVerify=true",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
        "-c",
        "protocol.ssh.allow=always",
        "-c",
        "protocol.file.allow=always",
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "remote.origin.uploadpack=git-upload-pack",
        "-c",
        "remote.origin.receivepack=git-receive-pack",
        "-c",
        "remote.origin.proxy=",
        "fetch",
        "--no-tags",
        "--",
        fixture.remote,
        "refs/heads/main:refs/remotes/origin/main",
      ]);
      expect(
        calls.map(({ command, args }) => [command, ...args]),
      ).toContainEqual([
        "git",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "credential.helper=",
        "-c",
        "core.gitProxy=none",
        "-c",
        "ssh.variant=ssh",
        "-c",
        "http.sslVerify=true",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
        "-c",
        "protocol.ssh.allow=always",
        "-c",
        "protocol.file.allow=always",
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "remote.origin.uploadpack=git-upload-pack",
        "-c",
        "remote.origin.receivepack=git-receive-pack",
        "-c",
        "remote.origin.proxy=",
        "merge",
        "--ff-only",
        "--no-edit",
        fixture.approvedSha,
      ]);
      expect(
        calls.some(({ args }) =>
          ["stash", "reset", "rebase", "checkout", "clean"].some((forbidden) =>
            args.includes(forbidden),
          ),
        ),
      ).toBe(false);
    } finally {
      application.close();
    }
  });

  test("disables checkout hooks while running reconciliation Git commands", async () => {
    const fixture = makeFixture();
    const hooksPath = join(fixture.root, "hooks");
    const markerPath = join(fixture.root, "unexpected-hook-run");
    mkdirSync(hooksPath);
    const postMergeHook = join(hooksPath, "post-merge");
    writeFileSync(
      postMergeHook,
      `#!/bin/sh\nprintf hook-ran > ${JSON.stringify(markerPath)}\nexit 42\n`,
      "utf8",
    );
    chmodSync(postMergeHook, 0o755);
    runGit(fixture.checkout, ["config", "core.hooksPath", hooksPath]);
    runGit(fixture.checkout, ["config", "core.fsmonitor", "true"]);

    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      [],
      { useDefaultProcessRunner: true },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("succeeded");
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      application.close();
    }
  });

  test("rejects custom Git transports without executing a remote helper", async () => {
    const fixture = makeFixture();
    const markerPath = join(fixture.root, "unexpected-remote-helper");
    const helperPath = join(fixture.root, "git-remote-conduit");
    writeFileSync(
      helperPath,
      `#!/bin/sh
printf helper-ran > ${shellQuote(markerPath)}
exit 17
`,
      "utf8",
    );
    chmodSync(helperPath, 0o755);
    runGit(fixture.checkout, [
      "remote",
      "set-url",
      "origin",
      "conduit::untrusted-helper-payload",
    ]);
    const previousPath = process.env.PATH;
    process.env.PATH = `${fixture.root}:${previousPath ?? "/usr/bin:/bin"}`;
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
      {
        maxAttempts: 1,
        processRunner: {
          run(invocation) {
            calls.push(invocation);
            return defaultReconciliationProcessRunner.run(invocation);
          },
        },
      },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("failed");
      expect(run?.outcome).toMatchObject({
        status: "failed",
        evidence: {
          reason: "remote-transport-unsupported",
        },
      });
      expect(existsSync(markerPath)).toBe(false);
      expect(
        calls.some(({ args }) =>
          ["clone", "fetch", "merge"].some((operation) =>
            args.includes(operation),
          ),
        ),
      ).toBe(false);
    } finally {
      application.close();
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
    }
  });

  test("fails closed for SSH remotes without a trusted executable", async () => {
    const fixture = makeFixture();
    runGit(fixture.checkout, [
      "remote",
      "set-url",
      "origin",
      "ssh://git@example.test:2222/consumer.git",
    ]);
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
      { maxAttempts: 1 },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("failed");
      expect(run?.outcome).toMatchObject({
        status: "failed",
        evidence: { reason: "ssh-executable-unavailable" },
      });
      expect(
        calls.some(({ args }) =>
          ["clone", "fetch", "merge"].some((operation) =>
            args.includes(operation),
          ),
        ),
      ).toBe(false);
    } finally {
      application.close();
    }
  });

  test("uses an explicit trusted SSH executable instead of PATH-controlled ssh", async () => {
    const fixture = makeFixture();
    const sshUrl = "ssh://git@example.test:2222/consumer.git";
    runGit(fixture.checkout, ["remote", "set-url", "origin", sshUrl]);
    const pathBin = join(fixture.root, "path-bin");
    mkdirSync(pathBin);
    const pathMarker = join(fixture.root, "path-ssh-ran");
    writeMarkerExecutable(join(pathBin, "ssh"), pathMarker);
    const trustedPath = join(fixture.root, "trusted-ssh");
    const trustedMarker = join(fixture.root, "trusted-ssh-ran");
    writeMarkerExecutable(trustedPath, trustedMarker);
    const previousPath = process.env.PATH;
    process.env.PATH = `${pathBin}:${previousPath ?? "/usr/bin:/bin"}`;
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
      {
        maxAttempts: 1,
        processRunner: {
          run(invocation) {
            calls.push(invocation);
            return defaultReconciliationProcessRunner.run(invocation);
          },
        },
        sshExecutable: trustedPath,
      },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("failed");
      expect(existsSync(trustedMarker)).toBe(true);
      expect(existsSync(pathMarker)).toBe(false);
      expect(
        calls.some(({ args }) =>
          args.includes(`core.sshCommand=${trustedPath}`),
        ),
      ).toBe(true);
    } finally {
      application.close();
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
    }
  });

  test("neutralizes checkout-local core.sshCommand", async () => {
    const fixture = makeFixture();
    const sshUrl = "ssh://git@example.test:2222/consumer.git";
    runGit(fixture.checkout, ["remote", "set-url", "origin", sshUrl]);
    const maliciousPath = join(fixture.root, "malicious-ssh-command");
    const maliciousMarker = join(fixture.root, "malicious-ssh-command-ran");
    writeMarkerExecutable(maliciousPath, maliciousMarker, 0);
    runGit(fixture.checkout, ["config", "core.sshCommand", maliciousPath]);
    const trustedPath = join(fixture.root, "trusted-ssh");
    const trustedMarker = join(fixture.root, "trusted-ssh-ran");
    writeMarkerExecutable(trustedPath, trustedMarker);
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      [],
      {
        maxAttempts: 1,
        processRunner: {
          run(invocation) {
            return defaultReconciliationProcessRunner.run(invocation);
          },
        },
        sshExecutable: trustedPath,
      },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("failed");
      expect(existsSync(trustedMarker)).toBe(true);
      expect(existsSync(maliciousMarker)).toBe(false);
    } finally {
      application.close();
    }
  });

  test("blocks checkout-local filter commands before Git status or mutation", async () => {
    const fixture = makeFixture();
    const markerPath = join(fixture.root, "filter-command-ran");
    const filterPath = join(fixture.root, "filter-command");
    writeMarkerExecutable(filterPath, markerPath);
    writeFileSync(
      join(fixture.checkout, ".gitattributes"),
      "README.md filter=marker\n",
      "utf8",
    );
    runGit(fixture.checkout, ["add", ".gitattributes"]);
    runGit(fixture.checkout, ["config", "filter.marker.clean", filterPath]);
    runGit(fixture.checkout, ["config", "filter.marker.smudge", filterPath]);
    runGit(fixture.checkout, ["config", "filter.marker.process", filterPath]);
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
      {
        maxAttempts: 1,
        useDefaultProcessRunner: true,
        recordDefaultProcessRunner: true,
      },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("blocked");
      expect(run?.outcome).toMatchObject({
        status: "blocked",
        evidence: { reason: "git-config-command-unsupported" },
      });
      expect(existsSync(markerPath)).toBe(false);
      expect(
        calls.some(({ args }) =>
          ["status", "fetch", "merge"].some((operation) =>
            args.includes(operation),
          ),
        ),
      ).toBe(false);
    } finally {
      application.close();
    }
  });

  test("blocks checkout-local worktree diff and merge drivers", async () => {
    const fixture = makeFixture();
    const markerPath = join(fixture.root, "worktree-command-ran");
    const commandPath = join(fixture.root, "worktree-command");
    writeMarkerExecutable(commandPath, markerPath);
    runGit(fixture.checkout, ["config", "extensions.worktreeConfig", "true"]);
    writeFileSync(
      join(fixture.checkout, ".gitattributes"),
      "README.md diff=marker\n",
      "utf8",
    );
    runGit(fixture.checkout, ["add", ".gitattributes"]);
    runGit(fixture.checkout, [
      "config",
      "--worktree",
      "diff.marker.textconv",
      commandPath,
    ]);
    runGit(fixture.checkout, [
      "config",
      "--worktree",
      "merge.marker.driver",
      commandPath,
    ]);
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
      {
        maxAttempts: 1,
        useDefaultProcessRunner: true,
        recordDefaultProcessRunner: true,
      },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("blocked");
      expect(run?.outcome).toMatchObject({
        status: "blocked",
        evidence: { reason: "git-config-command-unsupported" },
      });
      expect(existsSync(markerPath)).toBe(false);
      expect(
        calls.some(({ args }) =>
          ["status", "fetch", "merge"].some((operation) =>
            args.includes(operation),
          ),
        ),
      ).toBe(false);
    } finally {
      application.close();
    }
  });

  test("blocks included command-bearing Git configuration without following it", async () => {
    const fixture = makeFixture();
    const markerPath = join(fixture.root, "included-filter-ran");
    const filterPath = join(fixture.root, "included-filter");
    const includedConfigPath = join(fixture.root, "included.gitconfig");
    writeMarkerExecutable(filterPath, markerPath);
    writeFileSync(
      includedConfigPath,
      `[filter "included"]\n\tprocess = ${filterPath}\n`,
      "utf8",
    );
    writeFileSync(
      join(fixture.checkout, ".gitattributes"),
      "README.md filter=included\n",
      "utf8",
    );
    runGit(fixture.checkout, ["add", ".gitattributes"]);
    runGit(fixture.checkout, ["config", "include.path", includedConfigPath]);
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
      {
        maxAttempts: 1,
        useDefaultProcessRunner: true,
        recordDefaultProcessRunner: true,
      },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("blocked");
      expect(run?.outcome).toMatchObject({
        status: "blocked",
        evidence: { reason: "git-config-command-unsupported" },
      });
      expect(existsSync(markerPath)).toBe(false);
      expect(
        calls.some(({ args }) =>
          ["status", "fetch", "merge"].some((operation) =>
            args.includes(operation),
          ),
        ),
      ).toBe(false);
    } finally {
      application.close();
    }
  });

  test("blocks checkout-local remote and credential command selectors", async () => {
    const fixture = makeFixture();
    const markerPath = join(fixture.root, "remote-command-ran");
    const commandPath = join(fixture.root, "remote-command");
    writeMarkerExecutable(commandPath, markerPath);
    runGit(fixture.checkout, [
      "config",
      "remote.origin.uploadpack",
      commandPath,
    ]);
    runGit(fixture.checkout, ["config", "credential.helper", commandPath]);
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
      {
        maxAttempts: 1,
        useDefaultProcessRunner: true,
        recordDefaultProcessRunner: true,
      },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("blocked");
      expect(run?.outcome).toMatchObject({
        status: "blocked",
        evidence: { reason: "git-config-command-unsupported" },
      });
      expect(existsSync(markerPath)).toBe(false);
      expect(
        calls.some(({ args }) =>
          ["status", "fetch", "merge"].some((operation) =>
            args.includes(operation),
          ),
        ),
      ).toBe(false);
    } finally {
      application.close();
    }
  });

  test("rejects checkout-local Git URL rewrites before transport execution", async () => {
    const fixture = makeFixture();
    const sshUrl = "ssh://git@example.test:2222/consumer.git";
    runGit(fixture.checkout, ["remote", "set-url", "origin", sshUrl]);
    const helperMarker = join(fixture.root, "rewritten-helper-ran");
    const helperPath = join(fixture.root, "git-remote-conduit");
    writeMarkerExecutable(helperPath, helperMarker);
    runGit(fixture.checkout, [
      "config",
      'url."conduit::rewritten".insteadOf',
      sshUrl,
    ]);
    const trustedPath = join(fixture.root, "trusted-ssh");
    writeMarkerExecutable(trustedPath, join(fixture.root, "trusted-ran"));
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      [],
      { maxAttempts: 1, sshExecutable: trustedPath },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("blocked");
      expect(run?.outcome).toMatchObject({
        status: "blocked",
        evidence: { reason: "git-url-rewrite-unsupported" },
      });
      expect(existsSync(helperMarker)).toBe(false);
    } finally {
      application.close();
    }
  });

  test("warms an already-current checkout without restarting its session", async () => {
    const fixture = makeFixture();
    runGit(fixture.checkout, [
      "fetch",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
    ]);
    runGit(fixture.checkout, ["merge", "--ff-only", "origin/main"]);
    let warmCount = 0;
    const restarts: string[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(async () => {
        warmCount += 1;
        return {
          status: "succeeded",
          summary: "project warmed",
          evidence: undefined,
        };
      }),
      [],
      {
        herdrSession: "consumer",
        sessionRestarter: {
          async restart() {
            restarts.push("unexpected");
            return {
              status: "succeeded",
              summary: "session restarted",
              evidence: undefined,
            };
          },
        },
      },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("succeeded");
      expect(run?.outcome).toMatchObject({
        status: "succeeded",
        evidence: {
          changed: false,
          fastForwarded: false,
          warmed: true,
          postWarmClean: true,
          restarted: false,
        },
      });
      expect(warmCount).toBe(1);
      expect(restarts).toEqual([]);
    } finally {
      application.close();
    }
  });

  test("records warm-up failure for an already-current checkout", async () => {
    const fixture = makeFixture();
    runGit(fixture.checkout, [
      "fetch",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
    ]);
    runGit(fixture.checkout, ["merge", "--ff-only", "origin/main"]);
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(async () => ({
        status: "failed",
        summary: "project operation failed",
        evidence: { reason: "warm-up-failed" },
      })),
      calls,
      { maxAttempts: 1 },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("failed");
      expect(run?.outcome).toMatchObject({
        status: "failed",
        evidence: {
          stage: "warm-up",
          changed: false,
          fastForwarded: false,
          reason: "warm-up-failed",
        },
      });
      expect(
        calls.some(
          ({ cwd, args }) =>
            cwd === fixture.checkout &&
            (args.includes("fetch") || args.includes("merge")),
        ),
      ).toBe(false);
    } finally {
      application.close();
    }
  });

  test("blocks a generated diff from an already-current checkout", async () => {
    const fixture = makeFixture();
    runGit(fixture.checkout, [
      "fetch",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
    ]);
    runGit(fixture.checkout, ["merge", "--ff-only", "origin/main"]);
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(async ({ target }) => {
        writeFileSync(join(target.checkoutPath, "warmup.txt"), "generated\n");
        return {
          status: "succeeded",
          summary: "project warmed",
          evidence: undefined,
        };
      }),
      calls,
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("blocked");
      expect(run?.outcome).toMatchObject({
        status: "blocked",
        evidence: {
          stage: "post-warm-verification",
          reason: "repository-diff-after-warm-up",
        },
      });
      expect(
        calls.some(
          ({ cwd, args }) =>
            cwd === fixture.checkout &&
            (args.includes("fetch") || args.includes("merge")),
        ),
      ).toBe(false);
    } finally {
      application.close();
    }
  });

  test("restarts the declared Herdr session after clean warm-up", async () => {
    const fixture = makeFixture();
    const restarts: string[] = [];
    const sessionRestarter: ProjectSessionRestarter = {
      async restart({ target, approvedRevision }) {
        restarts.push(`${target.herdrSession}:${approvedRevision}`);
        return {
          status: "succeeded",
          summary: "session restarted",
          evidence: { restarted: true },
        };
      },
    };
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      [],
      { herdrSession: "consumer", sessionRestarter },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("succeeded");
      expect(run?.outcome).toMatchObject({
        status: "succeeded",
        evidence: {
          stage: "complete",
          warmed: true,
          postWarmClean: true,
          restarted: true,
        },
      });
      expect(restarts).toEqual([`consumer:${fixture.approvedSha}`]);
    } finally {
      application.close();
    }
  });

  test("records a restart failure separately after clean warm-up", async () => {
    const fixture = makeFixture();
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      [],
      {
        herdrSession: "consumer",
        maxAttempts: 1,
        sessionRestarter: {
          async restart() {
            return {
              status: "failed",
              summary: "session restart failed",
              evidence: { unit: "herdr@consumer.service" },
            };
          },
        },
      },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("failed");
      expect(run?.outcome).toMatchObject({
        status: "failed",
        evidence: {
          stage: "restart",
          reason: "session-restart-failed",
          warmed: true,
          postWarmClean: true,
          restarted: false,
        },
      });
    } finally {
      application.close();
    }
  });

  test("blocks conflicting active work before inspecting or mutating Git", async () => {
    const fixture = makeFixture();
    const calls: ProcessInvocation[] = [];
    let warmCalled = false;
    const operation: ProjectOperation = {
      async inspect() {
        return { status: "busy", reason: "operator session is active" };
      },
      async warm() {
        warmCalled = true;
        return {
          status: "succeeded",
          summary: "project warmed",
          evidence: undefined,
        };
      },
    };
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      operation,
      calls,
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("blocked");
      expect(run?.outcome).toMatchObject({
        status: "blocked",
        evidence: {
          stage: "preflight",
          reason: "conflicting-active-work",
        },
      });
      expect(warmCalled).toBe(false);
      expect(
        calls.some(({ args }) =>
          ["status", "fetch", "merge"].some((operation) =>
            args.includes(operation),
          ),
        ),
      ).toBe(false);
    } finally {
      application.close();
    }
  });

  test("blocks tracked and untracked dirt before fetch or fast-forward", async () => {
    for (const kind of ["tracked", "untracked"] as const) {
      const fixture = makeFixture();
      if (kind === "tracked") {
        writeFileSync(join(fixture.checkout, "README.md"), "local\n", "utf8");
      } else {
        writeFileSync(join(fixture.checkout, "local.txt"), "local\n", "utf8");
      }
      const calls: ProcessInvocation[] = [];
      const { application } = makeApplication(
        fixture,
        makeProvider(fixture.approvedSha),
        makeProjectOperation(),
        calls,
      );

      try {
        application.ingestReceipt(makeReceipt(fixture.approvedSha));
        const [run] = await application.runPendingActions();

        expect(run?.status).toBe("blocked");
        expect(run?.outcome).toMatchObject({
          status: "blocked",
          evidence: { stage: "preflight", reason: "checkout-dirty" },
        });
        expect(runGit(fixture.checkout, ["rev-parse", "HEAD"])).toBe(
          fixture.initialSha,
        );
        expect(calls.some(({ args }) => args.includes("fetch"))).toBe(false);
        expect(calls.some(({ args }) => args.includes("merge"))).toBe(false);
      } finally {
        application.close();
      }
    }
  });

  test("blocks local divergence before fetch without rewriting the local branch", async () => {
    const fixture = makeFixture();
    writeFileSync(join(fixture.checkout, "local.txt"), "local\n", "utf8");
    runGit(fixture.checkout, ["add", "local.txt"]);
    runGit(fixture.checkout, ["commit", "-m", "local work"]);
    const localSha = runGit(fixture.checkout, ["rev-parse", "HEAD"]);
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("blocked");
      expect(run?.outcome).toMatchObject({
        status: "blocked",
        evidence: { stage: "fast-forward", reason: "checkout-diverged" },
      });
      expect(runGit(fixture.checkout, ["rev-parse", "HEAD"])).toBe(localSha);
      expect(
        calls.some(
          ({ cwd, args }) =>
            cwd === fixture.checkout &&
            (args.includes("fetch") || args.includes("merge")),
        ),
      ).toBe(false);
    } finally {
      application.close();
    }
  });

  test("handles clean and in-progress linked worktrees at the action boundary", async () => {
    for (const operationInProgress of [false, true]) {
      const fixture = makeFixture();
      const linkedCheckout = join(fixture.root, "linked-checkout");
      runGit(fixture.checkout, [
        "worktree",
        "add",
        "--detach",
        linkedCheckout,
        fixture.initialSha,
      ]);
      runGit(fixture.checkout, ["switch", "--detach", fixture.initialSha]);
      runGit(linkedCheckout, ["switch", "main"]);
      if (operationInProgress) {
        const mergeHead = runGit(linkedCheckout, [
          "rev-parse",
          "--git-path",
          "MERGE_HEAD",
        ]);
        writeFileSync(
          resolve(linkedCheckout, mergeHead),
          `${fixture.approvedSha}\n`,
          "utf8",
        );
      }
      const calls: ProcessInvocation[] = [];
      const { application } = makeApplication(
        fixture,
        makeProvider(fixture.approvedSha),
        makeProjectOperation(),
        calls,
        { targetCheckoutPath: linkedCheckout },
      );

      try {
        application.ingestReceipt(makeReceipt(fixture.approvedSha));
        const [run] = await application.runPendingActions();

        if (operationInProgress) {
          expect(run?.status).toBe("blocked");
          expect(run?.outcome).toMatchObject({
            status: "blocked",
            evidence: {
              stage: "preflight",
              reason: "git-operation-in-progress",
            },
          });
          expect(
            calls.some(
              ({ cwd, args }) =>
                cwd === linkedCheckout && args.includes("fetch"),
            ),
          ).toBe(false);
          expect(runGit(linkedCheckout, ["rev-parse", "HEAD"])).toBe(
            fixture.initialSha,
          );
        } else {
          expect(run?.status).toBe("succeeded");
          expect(runGit(linkedCheckout, ["rev-parse", "HEAD"])).toBe(
            fixture.approvedSha,
          );
        }
      } finally {
        application.close();
      }
    }
  });

  test("blocks an in-progress Git operation before fetch", async () => {
    const fixture = makeFixture();
    const gitDirectory = runGit(fixture.checkout, ["rev-parse", "--git-dir"]);
    writeFileSync(
      join(fixture.checkout, gitDirectory, "MERGE_HEAD"),
      `${fixture.approvedSha}\n`,
      "utf8",
    );
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("blocked");
      expect(run?.outcome).toMatchObject({
        status: "blocked",
        evidence: { stage: "preflight", reason: "git-operation-in-progress" },
      });
      expect(calls.some(({ args }) => args.includes("fetch"))).toBe(false);
    } finally {
      application.close();
    }
  });

  test("blocks non-green and non-exact provider revisions before mutation", async () => {
    const cases = [
      { name: "non-green", reason: "revision-not-green" },
      { name: "non-exact", reason: "revision-not-exact" },
    ] as const;

    for (const current of cases) {
      const fixture = makeFixture();
      const provider =
        current.name === "non-green"
          ? makeProvider(fixture.approvedSha, {
              checkRuns: [
                {
                  name: "build",
                  sha: fixture.approvedSha,
                  status: "completed",
                  conclusion: "failure",
                },
              ],
            })
          : makeProvider(fixture.approvedSha, {
              sha: "0".repeat(40),
              checkRuns: [
                {
                  name: "build",
                  sha: "0".repeat(40),
                  status: "completed",
                  conclusion: "success",
                },
              ],
            });
      const calls: ProcessInvocation[] = [];
      const { application } = makeApplication(
        fixture,
        provider,
        makeProjectOperation(),
        calls,
      );

      try {
        application.ingestReceipt(makeReceipt(fixture.approvedSha));
        const [run] = await application.runPendingActions();

        expect(run?.status).toBe("blocked");
        expect(run?.outcome).toMatchObject({
          status: "blocked",
          evidence: { stage: "revision-check", reason: current.reason },
        });
        expect(calls.some(({ args }) => args.includes("fetch"))).toBe(false);
      } finally {
        application.close();
      }
    }
  });

  test("records warm-up failure after fast-forward without claiming success", async () => {
    const fixture = makeFixture();
    const calls: ProcessInvocation[] = [];
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(async () => ({
        status: "failed",
        summary: "project operation failed",
        evidence: { reason: "warm-up-failed" },
      })),
      calls,
      { maxAttempts: 1 },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("failed");
      expect(run?.outcome).toMatchObject({
        status: "failed",
        evidence: {
          stage: "warm-up",
          fastForwarded: true,
          reason: "warm-up-failed",
        },
      });
      expect(runGit(fixture.checkout, ["rev-parse", "HEAD"])).toBe(
        fixture.approvedSha,
      );
      expect(calls.some(({ args }) => args.includes("merge"))).toBe(true);
    } finally {
      application.close();
    }
  });

  test("retries warm-up after a fast-forward failure without repeating Git mutation", async () => {
    const fixture = makeFixture();
    const calls: ProcessInvocation[] = [];
    let now = new Date("2026-09-14T12:00:00.000Z");
    let warmCount = 0;
    const operation = makeProjectOperation(async () => {
      warmCount += 1;
      return warmCount === 1
        ? {
            status: "failed",
            summary: "temporary warm-up failure",
            evidence: { attempt: warmCount },
          }
        : {
            status: "succeeded",
            summary: "project warmed",
            evidence: { attempt: warmCount },
          };
    });
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      operation,
      calls,
      { now: () => now },
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [first] = await application.runPendingActions();

      expect(first?.status).toBe("retrying");
      expect(first?.outcome).toBeUndefined();
      expect(warmCount).toBe(1);
      expect(runGit(fixture.checkout, ["rev-parse", "HEAD"])).toBe(
        fixture.approvedSha,
      );

      now = new Date(now.getTime() + 10);
      const [second] = await application.runPendingActions();

      expect(second?.status).toBe("succeeded");
      expect(second?.outcome).toMatchObject({
        status: "succeeded",
        evidence: { warmed: true, postWarmClean: true },
      });
      expect(warmCount).toBe(2);
      expect(calls.filter(({ args }) => args.includes("merge"))).toHaveLength(
        1,
      );
    } finally {
      application.close();
    }
  });

  test("executes the persisted target snapshot after a target configuration changes", async () => {
    const fixture = makeFixture();
    const alternateCheckout = join(fixture.root, "alternate-checkout");
    runGit(fixture.root, ["clone", fixture.remote, alternateCheckout]);
    const databasePath = join(fixture.root, "conduit.sqlite");
    const initial = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      [],
      { databasePath },
    );
    initial.application.ingestReceipt(makeReceipt(fixture.approvedSha));
    initial.application.close();

    const calls: ProcessInvocation[] = [];
    const updated = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(),
      calls,
      { databasePath, targetCheckoutPath: alternateCheckout },
    );

    try {
      const [run] = await updated.application.runPendingActions();

      expect(run?.status).toBe("succeeded");
      expect(runGit(fixture.checkout, ["rev-parse", "HEAD"])).toBe(
        fixture.approvedSha,
      );
      const managedCalls = calls.filter(({ cwd }) => cwd === fixture.checkout);
      expect(managedCalls.length).toBeGreaterThan(0);
      expect(calls.some(({ args }) => args.includes("merge"))).toBe(true);
    } finally {
      updated.application.close();
    }
  });

  test(
    "keeps an independent competing worker out across lease expiry",
    async () => {
      const fixture = makeFixture();
      const databasePath = join(fixture.root, "conduit.sqlite");
      const enteredPath = join(fixture.root, "ssh-entered");
      const releasePath = join(fixture.root, "ssh-release");
      const workerResultPath = join(
        fixture.root,
        "competing-worker-result.json",
      );
      const childAttemptMarkerPath = join(fixture.root, "child-attempted");
      const childWriterAcquiredMarkerPath = join(
        fixture.root,
        "child-writer-acquired",
      );
      const childRecoveryMarkerPath = join(fixture.root, "child-recovered");
      const childExecutorMarkerPath = join(fixture.root, "child-executor-ran");
      const childManagedFetchMarkerPath = join(
        fixture.root,
        "child-managed-fetch-ran",
      );
      const controlDatabasePath = join(fixture.root, "conduit-control.sqlite");
      const controlResultPath = join(
        fixture.root,
        "control-worker-result.json",
      );
      const controlAttemptMarkerPath = join(
        fixture.root,
        "control-child-attempted",
      );
      const controlWriterAcquiredMarkerPath = join(
        fixture.root,
        "control-child-writer-acquired",
      );
      const controlRecoveryMarkerPath = join(
        fixture.root,
        "control-child-recovered",
      );
      const controlExecutorMarkerPath = join(
        fixture.root,
        "control-child-executor-ran",
      );
      const controlManagedFetchMarkerPath = join(
        fixture.root,
        "control-child-managed-fetch-ran",
      );
      const controlEnteredPath = join(fixture.root, "control-ssh-entered");
      const controlReleasePath = join(fixture.root, "control-ssh-release");
      const controlSshPath = join(fixture.root, "control-ssh");
      const controlInputPath = join(fixture.root, "control-worker-input.json");
      const pathBin = join(fixture.root, "path-bin");
      mkdirSync(pathBin);
      const pathMarker = join(fixture.root, "path-ssh-ran");
      writeMarkerExecutable(join(pathBin, "ssh"), pathMarker);
      const trustedSshPath = join(fixture.root, "trusted-ssh");
      const sshUrl = "ssh://git@example.test:2222/consumer.git";
      runGit(fixture.checkout, ["remote", "set-url", "origin", sshUrl]);
      const config = makeConfig(fixture.checkout);
      const configDocument = Object.fromEntries(
        Object.entries(config).filter(([key]) => key !== "revision"),
      );
      const workerScript = join(fixture.root, "competing-worker.ts");
      const workerInputPath = join(fixture.root, "competing-worker-input.json");
      const indexUrl = pathToFileURL(
        resolve(import.meta.dir, "../src/index.ts"),
      ).href;
      writeFileSync(
        workerScript,
        `import { readFileSync, writeFileSync } from "node:fs";
import { ConduitApplication, parseConfig } from ${JSON.stringify(indexUrl)};

const input = JSON.parse(readFileSync(process.argv[2], "utf8"));
await Bun.sleep(input.delayMs);
const result = (exitCode = 0, stdout = "", stderr = "") => ({
  exitCode,
  stdout,
  stderr,
});
let checkoutAtApproved = false;
const processRunner = {
  run(invocation) {
    const args = invocation.args;
    if (args.includes("merge") && invocation.cwd === input.checkoutPath) {
      checkoutAtApproved = true;
      return result();
    }
    if (args.includes("fetch") && invocation.cwd === input.checkoutPath) {
      writeFileSync(input.childManagedFetchMarkerPath, "executed", "utf8");
      return result();
    }
    if (args.includes("remote") && args.includes("get-url")) {
      return result(0, input.remoteUrl + "\\n");
    }
    if (args.includes("config")) {
      return result();
    }
    if (args.includes("symbolic-ref")) {
      return result(0, "main\\n");
    }
    if (args.includes("status") || args.includes("diff")) {
      return result();
    }
    if (args.includes("clone") || args.includes("merge-base")) {
      return result();
    }
    if (args.includes("rev-parse")) {
      const last = String(args.at(-1));
      if (args.includes("--git-path")) {
        return result(0, ".git/" + last + "\\n");
      }
      return result(
        0,
        (checkoutAtApproved ||
        last.includes("conduit-ancestry-probe") ||
        last.includes("refs/remotes")
          ? input.approvedSha
          : input.initialSha) + "\\n",
      );
    }
    return result();
  },
};

let application;
let payload;
try {
  writeFileSync(input.childAttemptMarkerPath, "attempted", "utf8");
  application = new ConduitApplication(parseConfig(input.config), {
    databasePath: input.databasePath,
    leaseDurationMs: 30_000,
    maxAttempts: 2,
    retryBaseDelayMs: 1,
    maxOutcomeBytes: 4096,
    hostReconciliation: {
      githubRevisionProvider: {
        async getRevision() {
          return {
            status: "found",
            sha: input.approvedSha,
            requiredChecks: ["build"],
            checkRuns: [
              {
                name: "build",
                sha: input.approvedSha,
                status: "completed",
                conclusion: "success",
              },
            ],
          };
        },
      },
      forgejoRevisionProvider: undefined,
      secretResolver: undefined,
      forgejoSecretResolver: undefined,
      projectOperations: new Map([
        [
          "project-update",
          {
            inspect: async () => {
              writeFileSync(input.childExecutorMarkerPath, "executed", "utf8");
              return { status: "idle", reason: undefined };
            },
            warm: async () => ({
              status: "succeeded",
              summary: "project warmed",
              evidence: undefined,
            }),
          },
        ],
      ]),
      sessionRestarter: undefined,
      processRunner,
      fileSystem: undefined,
      sshExecutable: input.trustedSshExecutable,
    },
  });
  writeFileSync(input.childWriterAcquiredMarkerPath, "acquired", "utf8");
  const recoveredAction = application.inspect().actions[0];
  if (
    recoveredAction?.status === "queued" &&
    recoveredAction.attempts === 1
  ) {
    writeFileSync(input.childRecoveryMarkerPath, "recovered", "utf8");
  }
  if (input.releaseParentPath !== undefined) {
    writeFileSync(input.releaseParentPath, "release", "utf8");
  }
  const runs = await application.runPendingActions();
  payload = {
    status: "acquired",
    runStatuses: runs.map((run) => run.status),
  };
} catch (error) {
  payload = {
    status: application === undefined ? "blocked" : "acquired-error",
    error: error instanceof Error ? error.message : String(error),
  };
} finally {
  application?.close();
  writeFileSync(input.workerResultPath, JSON.stringify(payload), "utf8");
}
`,
        "utf8",
      );
      chmodSync(workerScript, 0o755);
      writeFileSync(
        workerInputPath,
        JSON.stringify({
          config: configDocument,
          databasePath,
          checkoutPath: fixture.checkout,
          initialSha: fixture.initialSha,
          approvedSha: fixture.approvedSha,
          remoteUrl: sshUrl,
          delayMs: 32_000,
          workerResultPath,
          childAttemptMarkerPath,
          childWriterAcquiredMarkerPath,
          childRecoveryMarkerPath,
          childExecutorMarkerPath,
          childManagedFetchMarkerPath,
          trustedSshExecutable: trustedSshPath,
        }),
        "utf8",
      );
      writeFileSync(
        trustedSshPath,
        `#!/bin/sh
printf entered > ${shellQuote(enteredPath)}
${shellQuote(process.execPath)} ${shellQuote(workerScript)} ${shellQuote(workerInputPath)}
count=0
while [ ! -e ${shellQuote(workerResultPath)} ] && [ ! -e ${shellQuote(releasePath)} ]; do
  count=$((count + 1))
  if [ "$count" -ge 4000 ]; then
    printf '{"status":"ssh-timeout"}' > ${shellQuote(workerResultPath)}
    break
  fi
  sleep 0.01
done
printf release > ${shellQuote(releasePath)}
exit 1
`,
        "utf8",
      );
      chmodSync(trustedSshPath, 0o755);

      const previousPath = process.env.PATH;
      process.env.PATH = `${pathBin}:${previousPath ?? "/usr/bin:/bin"}`;
      const calls: ProcessInvocation[] = [];
      const first = makeApplication(
        fixture,
        makeProvider(fixture.approvedSha),
        makeProjectOperation(),
        calls,
        {
          databasePath,
          now: () => new Date(),
          leaseDurationMs: 30_000,
          maxAttempts: 1,
          processRunner: {
            run(invocation) {
              calls.push(invocation);
              return defaultReconciliationProcessRunner.run(invocation);
            },
          },
          sshExecutable: trustedSshPath,
        },
      );

      let firstRunPromise:
        | ReturnType<typeof first.application.runPendingActions>
        | undefined;
      try {
        first.application.ingestReceipt(makeReceipt(fixture.approvedSha));
        firstRunPromise = first.application.runPendingActions();
        await waitForFile(enteredPath);
        const claimedAction = first.application.inspect().actions[0];
        if (
          claimedAction?.leaseId === undefined ||
          claimedAction.leaseExpiresAt === undefined
        ) {
          throw new Error("Reconciliation action lease was not claimed");
        }
        const originalLeaseId = claimedAction.leaseId;
        const originalLeaseExpiresAt = claimedAction.leaseExpiresAt;
        await Bun.sleep(31_000);
        const renewedAction = first.application.inspect().actions[0];
        if (
          renewedAction?.leaseId === undefined ||
          renewedAction.leaseExpiresAt === undefined
        ) {
          throw new Error("Reconciliation action lease was not renewed");
        }
        expect(renewedAction.status).toBe("running");
        expect(renewedAction.attempts).toBe(1);
        expect(renewedAction.leaseId).toBe(originalLeaseId);
        expect(Date.parse(originalLeaseExpiresAt)).toBeLessThan(Date.now());
        expect(Date.parse(renewedAction.leaseExpiresAt)).toBeGreaterThan(
          Date.now(),
        );
        expect(Date.parse(renewedAction.leaseExpiresAt)).toBeGreaterThan(
          Date.parse(originalLeaseExpiresAt),
        );
        await waitForFile(workerResultPath, 8_000);
        expect(existsSync(workerResultPath)).toBe(true);
        const workerResult = JSON.parse(readFileSync(workerResultPath, "utf8"));
        expect(workerResult.status).toBe("blocked");
        expect(workerResult.error).toMatch(/already leased/);
        expect(existsSync(childAttemptMarkerPath)).toBe(true);
        expect(existsSync(childWriterAcquiredMarkerPath)).toBe(false);
        expect(existsSync(childRecoveryMarkerPath)).toBe(false);
        expect(existsSync(childExecutorMarkerPath)).toBe(false);
        expect(existsSync(childManagedFetchMarkerPath)).toBe(false);
        expect(existsSync(pathMarker)).toBe(false);
        expect(
          calls.some(
            ({ cwd, args }) =>
              cwd === fixture.checkout &&
              (args.includes("fetch") || args.includes("merge")),
          ),
        ).toBe(false);
        if (firstRunPromise === undefined) {
          throw new Error("Reconciliation worker did not start");
        }
        const [firstRun] = await firstRunPromise;
        expect(firstRun?.status).toBe("failed");
        expect(first.application.inspect().actions[0]).toMatchObject({
          attempts: 1,
          status: "failed",
        });
      } finally {
        writeFileSync(releasePath, "release\n", "utf8");
        await firstRunPromise?.catch(() => undefined);
        first.application.close();
        if (previousPath === undefined) {
          delete process.env.PATH;
        } else {
          process.env.PATH = previousPath;
        }
      }

      writeFileSync(
        controlSshPath,
        `#!/bin/sh
printf entered > ${shellQuote(controlEnteredPath)}
count=0
while [ ! -e ${shellQuote(controlReleasePath)} ] && [ ! -e ${shellQuote(controlResultPath)} ]; do
  count=$((count + 1))
  if [ "$count" -ge 4000 ]; then
    break
  fi
  sleep 0.01
done
exit 1
`,
        "utf8",
      );
      chmodSync(controlSshPath, 0o755);
      writeFileSync(
        controlInputPath,
        JSON.stringify({
          config: configDocument,
          databasePath: controlDatabasePath,
          checkoutPath: fixture.checkout,
          initialSha: fixture.initialSha,
          approvedSha: fixture.approvedSha,
          remoteUrl: sshUrl,
          delayMs: 32_000,
          workerResultPath: controlResultPath,
          childAttemptMarkerPath: controlAttemptMarkerPath,
          childWriterAcquiredMarkerPath: controlWriterAcquiredMarkerPath,
          childRecoveryMarkerPath: controlRecoveryMarkerPath,
          childExecutorMarkerPath: controlExecutorMarkerPath,
          childManagedFetchMarkerPath: controlManagedFetchMarkerPath,
          trustedSshExecutable: controlSshPath,
          releaseParentPath: controlReleasePath,
        }),
        "utf8",
      );

      const controlChild = Bun.spawn(
        [process.execPath, workerScript, controlInputPath],
        { stdout: "ignore", stderr: "ignore" },
      );
      const controlCalls: ProcessInvocation[] = [];
      const controlApplication = makeApplication(
        fixture,
        makeProvider(fixture.approvedSha),
        makeProjectOperation(),
        controlCalls,
        {
          databasePath: controlDatabasePath,
          now: () => new Date(),
          leaseDurationMs: 30_000,
          maxAttempts: 1,
          processRunner: makeProcessRunner(controlCalls),
          sshExecutable: controlSshPath,
        },
      );
      let controlRunPromise:
        | ReturnType<typeof controlApplication.application.runPendingActions>
        | undefined;
      let controlRunSettledPromise: Promise<unknown> | undefined;
      try {
        controlApplication.application.ingestReceipt(
          makeReceipt(fixture.approvedSha),
        );
        controlRunPromise = controlApplication.application.runPendingActions();
        controlRunSettledPromise = controlRunPromise.then(
          () => undefined,
          (error: unknown) => error,
        );
        await waitForFile(controlEnteredPath);
        await waitForFile(controlResultPath, 38_000);
        const controlResult = JSON.parse(
          readFileSync(controlResultPath, "utf8"),
        );
        expect(controlResult.status).toBe("acquired");
        expect(controlResult.runStatuses).toContain("succeeded");
        expect(existsSync(controlAttemptMarkerPath)).toBe(true);
        expect(existsSync(controlWriterAcquiredMarkerPath)).toBe(true);
        expect(existsSync(controlRecoveryMarkerPath)).toBe(true);
        expect(existsSync(controlExecutorMarkerPath)).toBe(true);
        expect(existsSync(controlManagedFetchMarkerPath)).toBe(true);
        if (controlRunSettledPromise === undefined) {
          throw new Error("Synchronous control did not start");
        }
        const controlRunError = await controlRunSettledPromise;
        expect(controlRunError instanceof Error).toBe(true);
        if (!(controlRunError instanceof Error)) {
          throw new Error("Synchronous control unexpectedly completed");
        }
        expect(controlRunError.message).toMatch(/process lease was lost/);
        expect(runGit(fixture.checkout, ["rev-parse", "HEAD"])).toBe(
          fixture.initialSha,
        );
        expect(
          controlCalls.some(
            ({ cwd, args }) =>
              cwd === fixture.checkout &&
              (args.includes("fetch") || args.includes("merge")),
          ),
        ).toBe(false);
      } finally {
        writeFileSync(controlReleasePath, "release\n", "utf8");
        await controlRunPromise?.catch(() => undefined);
        await controlChild.exited;
        controlApplication.application.close();
      }
    },
    { timeout: 95_000 },
  );

  test("blocks completion when warm-up leaves a repository diff", async () => {
    const fixture = makeFixture();
    const { application } = makeApplication(
      fixture,
      makeProvider(fixture.approvedSha),
      makeProjectOperation(async ({ target }) => {
        writeFileSync(
          join(target.checkoutPath, "warmup.txt"),
          "generated\n",
          "utf8",
        );
        return {
          status: "succeeded",
          summary: "project warmed",
          evidence: undefined,
        };
      }),
    );

    try {
      application.ingestReceipt(makeReceipt(fixture.approvedSha));
      const [run] = await application.runPendingActions();

      expect(run?.status).toBe("blocked");
      expect(run?.outcome).toMatchObject({
        status: "blocked",
        evidence: {
          stage: "post-warm-verification",
          reason: "repository-diff-after-warm-up",
        },
      });
      expect(readFileSync(join(fixture.checkout, "warmup.txt"), "utf8")).toBe(
        "generated\n",
      );
    } finally {
      application.close();
    }
  });
});
