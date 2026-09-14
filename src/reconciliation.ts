import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, parse as parsePath, resolve } from "node:path";
import { isSafeGitBranch } from "./config.ts";
import { isGitHubRevisionGreen, parseGitHubPollResponse } from "./github.ts";
import type {
  ActionExecutionRequest,
  ActionExecutionResult,
  ActionExecutor,
  ActionExternalEffect,
  HostReconciliationStage,
  HostTargetConfig,
  JsonObject,
  ProcessResult,
  ProcessRunner,
  ProjectOperation,
  ProjectOperationInspection,
  ProjectOperationRequest,
  ProjectOperationResult,
  ProjectSessionRestartRequest,
  ProjectSessionRestarter,
  ReconciliationFileSystem,
  RepositoryRevisionProvider,
  RepositoryRevisionResponse,
  SecretResolver,
} from "./types.ts";

const MAX_TARGET_STRING_BYTES = 512;
const MAX_PROCESS_OUTPUT_BYTES = 64 * 1024;
const PROCESS_TIMEOUT_MS = 5 * 60 * 1_000;
const PROCESS_TERMINATION_GRACE_MS = 100;
const PROCESS_OUTPUT_DRAIN_GRACE_MS = 100;
const SAFE_GIT_CONFIG_ARGS = [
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
] as const;
const GIT_OPERATION_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "REBASE_HEAD",
  "BISECT_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
] as const;
const SAFE_REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SAFE_SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_REVISION = /^[0-9a-f]{40,64}$/i;

/**
 * Options used to construct a host-reconciliation action executor.
 */
export interface HostReconciliationExecutorOptions {
  /** Current managed targets used to authorize persisted host-target snapshots. */
  readonly targets: readonly HostTargetConfig[];
  /** GitHub repository revision provider, or undefined when unavailable. */
  readonly githubRevisionProvider: RepositoryRevisionProvider | undefined;
  /** Forgejo repository revision provider, or undefined when unavailable. */
  readonly forgejoRevisionProvider: RepositoryRevisionProvider | undefined;
  /** Runtime GitHub credential resolver, or undefined when unavailable. */
  readonly secretResolver: SecretResolver | undefined;
  /** Runtime Forgejo credential resolver, or undefined when unavailable. */
  readonly forgejoSecretResolver: SecretResolver | undefined;
  /** Public project operations keyed by their configured names. */
  readonly projectOperations:
    | ReadonlyMap<string, ProjectOperation>
    | Readonly<Record<string, ProjectOperation>>;
  /** Public Herdr-session restart boundary, or undefined when no session is restarted. */
  readonly sessionRestarter: ProjectSessionRestarter | undefined;
  /** Injected process boundary, or undefined for the safe default runner. */
  readonly processRunner: ProcessRunner | undefined;
  /** Injected marker filesystem boundary, or undefined for the local filesystem. */
  readonly fileSystem: ReconciliationFileSystem | undefined;
  /** Explicit absolute SSH executable, or undefined to fail closed for SSH transports. */
  readonly sshExecutable: string | undefined;
}

/**
 * Runtime host-reconciliation dependencies supplied by an application embedding.
 *
 * The application adds the current target definitions from its validated configuration before
 * constructing the executor; queued plans still execute only their own persisted target snapshot.
 */
export type HostReconciliationDependencies = Omit<
  HostReconciliationExecutorOptions,
  "targets"
>;

/**
 * Error raised when a repository revision provider returns an unsafe response.
 */
export class RepositoryRevisionValidationError extends Error {
  /**
   * Create a repository revision response validation error.
   *
   * @param message Bounded validation detail.
   */
  constructor(message: string) {
    super(message);
    this.name = "RepositoryRevisionValidationError";
  }
}

/**
 * Validate a provider response used to approve one exact managed-repository revision.
 *
 * @param value Unknown value returned by a repository revision provider.
 * @returns A bounded normalized response.
 * @throws RepositoryRevisionValidationError when the response is unsafe.
 */
export function parseRepositoryRevisionResponse(
  value: unknown,
): RepositoryRevisionResponse {
  if (!isRecord(value)) {
    throw new RepositoryRevisionValidationError(
      "repository revision response must be an object",
    );
  }
  if (value.status !== "found" && value.status !== "not-found") {
    throw new RepositoryRevisionValidationError(
      "repository revision response.status must be 'found' or 'not-found'",
    );
  }
  if (value.status === "not-found") {
    if (value.sha !== undefined) {
      throw new RepositoryRevisionValidationError(
        "repository revision response.sha must be undefined when not-found",
      );
    }
    return {
      status: "not-found",
      sha: undefined,
      requiredChecks: [],
      checkRuns: [],
    };
  }

  const rawResponse = {
    status: "changed",
    sha: value.sha,
    requiredChecks: value.requiredChecks,
    checkRuns: value.checkRuns,
    etag: undefined,
    lastModified: undefined,
    providerCursor: undefined,
    observedAt: undefined,
    deliveryId: undefined,
  };
  let response: ReturnType<typeof parseGitHubPollResponse>;
  try {
    response = parseGitHubPollResponse(rawResponse);
  } catch (error) {
    throw new RepositoryRevisionValidationError(errorMessage(error));
  }
  if (response.sha === undefined || !SAFE_REVISION.test(response.sha)) {
    throw new RepositoryRevisionValidationError(
      "repository revision response.sha must be a full hexadecimal commit revision",
    );
  }
  return {
    status: "found",
    sha: response.sha,
    requiredChecks: response.requiredChecks,
    checkRuns: response.checkRuns,
  };
}

/**
 * Filesystem implementation used by the host reconciler in production.
 */
export const defaultReconciliationFileSystem: ReconciliationFileSystem = {
  exists: existsSync,
};

/**
 * Process implementation used by the host reconciler in production.
 *
 * It invokes Git asynchronously with an argv array, bounded output, and a timeout. Each child is
 * detached into its own process group so timeout, output overflow, and retained pipes receive a
 * bounded SIGTERM/SIGKILL escalation. It passes only a small allowlist of environment values, so
 * inherited repository-location, credential, and command-redirection variables cannot redirect or
 * silently authorize a safety check.
 */
export const defaultReconciliationProcessRunner: ProcessRunner = {
  async run(invocation): Promise<ProcessResult> {
    const child = Bun.spawn([invocation.command, ...invocation.args], {
      cwd: invocation.cwd,
      detached: true,
      env: sanitizedEnvironment(invocation.env),
      stdout: "pipe",
      stderr: "pipe",
    });
    const childExit = child.exited.then(
      () => undefined,
      () => undefined,
    );
    let stdoutCapture: ProcessOutputCapture | undefined;
    let stderrCapture: ProcessOutputCapture | undefined;
    let terminated = false;
    let terminationPromise: Promise<void> | undefined;
    let resolveTermination: (() => void) | undefined;
    const terminationNotice = new Promise<void>((resolve) => {
      resolveTermination = resolve;
    });
    const signalGroup = (signal: NodeJS.Signals): void => {
      if (process.platform !== "win32") {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall back to the direct child when process groups are unavailable.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // The child may have exited between the bounded signal attempts.
      }
    };
    const terminate = (): Promise<void> => {
      if (terminationPromise !== undefined) {
        return terminationPromise;
      }
      terminated = true;
      stdoutCapture?.cancel();
      stderrCapture?.cancel();
      signalGroup("SIGTERM");
      terminationPromise = (async () => {
        await settleWithin(childExit, PROCESS_TERMINATION_GRACE_MS);
        signalGroup("SIGKILL");
        await settleWithin(childExit, PROCESS_TERMINATION_GRACE_MS);
        resolveTermination?.();
      })();
      return terminationPromise;
    };

    stdoutCapture = captureProcessOutput(child.stdout, () => {
      void terminate();
    });
    stderrCapture = captureProcessOutput(child.stderr, () => {
      void terminate();
    });
    const outputPromise = Promise.all([
      stdoutCapture.promise,
      stderrCapture.promise,
    ]);
    const terminatedResult = async (): Promise<ProcessResult> => {
      if (terminationPromise !== undefined) {
        await terminationPromise;
      }
      const output = await settleWithin(
        outputPromise,
        PROCESS_TERMINATION_GRACE_MS,
      ).catch(() => ({ done: false as const }));
      const [stdout, stderr] = output.done
        ? output.value
        : [stdoutCapture?.snapshot() ?? "", stderrCapture?.snapshot() ?? ""];
      const exitCode = child.exitCode;
      return {
        exitCode: exitCode === null || exitCode === 0 ? 1 : exitCode,
        stdout,
        stderr,
      };
    };
    const completed = Promise.all([outputPromise, child.exited]).then(
      ([[stdout, stderr], exitCode]) =>
        terminated
          ? terminatedResult()
          : {
              exitCode,
              stdout,
              stderr,
            },
      async () => {
        await terminate();
        return terminatedResult();
      },
    );
    const exitedWithDrain = child.exited.then(
      async (exitCode) => {
        const output = await settleWithin(
          outputPromise,
          PROCESS_OUTPUT_DRAIN_GRACE_MS,
        ).catch(() => ({ done: false as const }));
        if (output.done && !terminated) {
          return {
            exitCode,
            stdout: output.value[0],
            stderr: output.value[1],
          };
        }
        await terminate();
        return terminatedResult();
      },
      async () => {
        await terminate();
        return terminatedResult();
      },
    );
    const timeout = setTimeout(() => {
      void terminate();
    }, PROCESS_TIMEOUT_MS);
    try {
      return await Promise.race([
        completed,
        exitedWithDrain,
        terminationNotice.then(() => terminatedResult()),
      ]);
    } finally {
      clearTimeout(timeout);
      if (terminated) {
        stdoutCapture.cancel();
        stderrCapture.cancel();
      }
    }
  },
};

/**
 * Executes one host-reconciliation action through provider, Git, and project-operation seams.
 *
 * The executor performs every read and safety check before changing the managed checkout. Its
 * only managed-checkout mutations are a ref-scoped fetch and an explicit `merge --ff-only`; it
 * never repairs a checkout by stashing, resetting, rebasing, cleaning, force-checking out, or
 * discarding work. An isolated temporary clone is used for the pre-mutation ancestry probe.
 */
export class HostReconciliationExecutor implements ActionExecutor {
  private readonly targets: ReadonlyMap<string, HostTargetConfig>;
  private readonly githubRevisionProvider:
    | RepositoryRevisionProvider
    | undefined;
  private readonly forgejoRevisionProvider:
    | RepositoryRevisionProvider
    | undefined;
  private readonly secretResolver: SecretResolver | undefined;
  private readonly forgejoSecretResolver: SecretResolver | undefined;
  private readonly projectOperations:
    | ReadonlyMap<string, ProjectOperation>
    | Readonly<Record<string, ProjectOperation>>;
  private readonly sessionRestarter: ProjectSessionRestarter | undefined;
  private readonly processRunner: ProcessRunner;
  private readonly fileSystem: ReconciliationFileSystem;
  private readonly sshExecutable: string | undefined;

  /**
   * Create a host-reconciliation executor with injected external boundaries.
   *
   * @param options Target registry and provider, process, filesystem, and project-operation seams.
   */
  constructor(options: HostReconciliationExecutorOptions) {
    this.targets = new Map(
      options.targets.map((target) => [target.id, target]),
    );
    this.githubRevisionProvider = options.githubRevisionProvider;
    this.forgejoRevisionProvider = options.forgejoRevisionProvider;
    this.secretResolver = options.secretResolver;
    this.forgejoSecretResolver = options.forgejoSecretResolver;
    this.projectOperations = options.projectOperations;
    this.sessionRestarter = options.sessionRestarter;
    this.processRunner =
      options.processRunner ?? defaultReconciliationProcessRunner;
    this.fileSystem = options.fileSystem ?? defaultReconciliationFileSystem;
    this.sshExecutable = trustedSshExecutable(options.sshExecutable);
  }

  /**
   * Reconcile one leased action's target checkout to the exact green event revision.
   *
   * @param request Durable action request supplied by the application worker.
   * @returns A staged result that distinguishes blocked safety checks from failed operations.
   */
  async execute(
    request: ActionExecutionRequest,
  ): Promise<ActionExecutionResult> {
    if (request.action.kind !== "host-reconciliation") {
      return failedResult(
        "Host reconciliation executor received another action kind",
        "not-sent",
        { stage: "preflight", reason: "action-kind-mismatch" },
      );
    }

    const target = hostTargetFromInput(request.input, request.action.targetId);
    if (target === undefined) {
      return blockedResult(
        "Host reconciliation target snapshot is invalid",
        "preflight",
        request.action.targetId,
        "target-snapshot-invalid",
      );
    }
    if (!this.targets.has(target.id)) {
      return blockedResult(
        "Host reconciliation target is no longer configured",
        "preflight",
        target.id,
        "target-not-configured",
      );
    }
    const targetError = validateTarget(target);
    if (targetError !== undefined) {
      return blockedResult(
        "Host reconciliation target is unsafe",
        "preflight",
        target.id,
        targetError,
      );
    }

    if (request.event.state !== "green") {
      return blockedResult(
        "Host reconciliation requires a green canonical revision",
        "revision-check",
        target.id,
        "revision-not-green",
      );
    }
    if (!SAFE_REVISION.test(request.event.sha)) {
      return blockedResult(
        "Host reconciliation received an unsafe revision",
        "revision-check",
        target.id,
        "unsafe-approved-revision",
      );
    }
    if (
      request.event.repository !== target.repository ||
      !matchesTargetRef(request.event.ref, target.defaultBranch)
    ) {
      return blockedResult(
        "Host reconciliation received a revision for another repository or branch",
        "revision-check",
        target.id,
        "revision-target-mismatch",
      );
    }

    const gitConfiguration = await this.inspectGitConfiguration(target);
    if (gitConfiguration === undefined) {
      return failedResult(
        "Managed checkout Git configuration could not be inspected",
        "not-sent",
        revisionEvidence(target, "preflight", "git-config-read-failed"),
      );
    }
    if (gitConfiguration !== "safe") {
      return blockedResult(
        "Managed checkout contains unsupported command-bearing Git configuration",
        "preflight",
        target.id,
        gitConfiguration,
      );
    }

    const provider = providerForTarget(
      target,
      this.githubRevisionProvider,
      this.forgejoRevisionProvider,
    );
    if (provider === undefined) {
      return failedResult(
        "Managed repository revision provider is unavailable",
        "not-sent",
        revisionEvidence(target, "revision-check", "provider-unavailable"),
      );
    }
    const credentialResult = await resolveCredential(
      target,
      this.secretResolver,
      this.forgejoSecretResolver,
    );
    if (!credentialResult.ok) {
      return failedResult(
        "Managed repository credential could not be resolved",
        "not-sent",
        revisionEvidence(target, "revision-check", "credential-unavailable"),
      );
    }

    let revision: RepositoryRevisionResponse;
    try {
      const rawRevision = await provider.getRevision({
        provider: target.provider,
        repository: target.repository,
        ref: `refs/heads/${target.defaultBranch}`,
        credential: credentialResult.credential,
      });
      revision = parseRepositoryRevisionResponse(rawRevision);
    } catch {
      return failedResult(
        "Managed repository revision could not be confirmed",
        "not-sent",
        revisionEvidence(target, "revision-check", "provider-read-failed"),
      );
    }
    if (revision.status !== "found" || revision.sha === undefined) {
      return blockedResult(
        "Managed repository default branch was not found",
        "revision-check",
        target.id,
        "revision-not-found",
      );
    }
    if (revision.sha !== request.event.sha) {
      return blockedResult(
        "Managed repository revision did not match the approved event",
        "revision-check",
        target.id,
        "revision-not-exact",
        { approvedRevision: request.event.sha, remoteRevision: revision.sha },
      );
    }
    if (
      !isGitHubRevisionGreen(
        revision.sha,
        revision.requiredChecks,
        revision.checkRuns,
      )
    ) {
      return blockedResult(
        "Managed repository revision has not passed its required checks",
        "revision-check",
        target.id,
        "revision-not-green",
        { approvedRevision: revision.sha },
      );
    }

    const operation = findProjectOperation(
      this.projectOperations,
      target.warmupOperation,
    );
    if (operation === undefined) {
      return blockedResult(
        "Configured project warm-up operation is unavailable",
        "preflight",
        target.id,
        "warmup-operation-unavailable",
      );
    }
    if (!isProjectOperation(operation)) {
      return failedResult(
        "Configured project warm-up operation is invalid",
        "not-sent",
        revisionEvidence(target, "preflight", "invalid-warmup-operation"),
      );
    }
    const operationRequest: ProjectOperationRequest = {
      target,
      approvedRevision: revision.sha,
      event: request.event,
    };
    let inspection: ProjectOperationInspection;
    try {
      inspection = await operation.inspect(operationRequest);
    } catch {
      return failedResult(
        "Project active-work inspection failed",
        "not-sent",
        revisionEvidence(target, "preflight", "active-work-inspection-failed"),
      );
    }
    if (!isProjectOperationInspection(inspection)) {
      return failedResult(
        "Project active-work inspection returned an invalid state",
        "not-sent",
        revisionEvidence(target, "preflight", "invalid-active-work-state"),
      );
    }
    if (inspection.status === "busy") {
      return blockedResult(
        "Managed project has conflicting active work",
        "preflight",
        target.id,
        "conflicting-active-work",
        inspection.reason === undefined ? {} : { detail: inspection.reason },
      );
    }
    if (inspection.status !== "idle") {
      return failedResult(
        "Project active-work inspection returned an invalid state",
        "not-sent",
        revisionEvidence(target, "preflight", "invalid-active-work-state"),
      );
    }

    const initial = await this.inspectCheckout(target);
    if (initial.kind !== "ready") {
      return initial.result;
    }
    if (initial.currentSha === revision.sha) {
      return this.warmAndVerify(
        target,
        revision.sha,
        operation,
        operationRequest,
        fastForwardedOnRecovery(request),
      );
    }

    const ancestryResult = await this.verifyLocalAncestry(
      target,
      initial.currentSha,
      revision.sha,
    );
    if (!("url" in ancestryResult)) {
      return ancestryResult;
    }

    const remoteRef = `refs/heads/${target.defaultBranch}`;
    const trackingRef = `refs/remotes/${target.remote}/${target.defaultBranch}`;
    const fetchResult = await this.runGit(target, [
      "fetch",
      "--no-tags",
      "--",
      ancestryResult.url,
      `${remoteRef}:${trackingRef}`,
    ]);
    if (fetchResult === undefined || fetchResult.exitCode !== 0) {
      return failedResult(
        "Managed repository fetch failed",
        "not-sent",
        revisionEvidence(target, "fetch", "fetch-failed", {
          approvedRevision: revision.sha,
        }),
      );
    }

    const fetchedRemote = await this.readGitOutput(target, [
      "rev-parse",
      "--verify",
      `${trackingRef}^{commit}`,
    ]);
    if (fetchedRemote === undefined) {
      return failedResult(
        "Fetched managed repository revision could not be read",
        "not-sent",
        revisionEvidence(target, "fetch", "fetched-revision-unavailable"),
      );
    }
    if (fetchedRemote !== revision.sha) {
      return blockedResult(
        "Managed repository changed while it was being reconciled",
        "fetch",
        target.id,
        "remote-revision-changed",
        { approvedRevision: revision.sha, fetchedRevision: fetchedRemote },
      );
    }

    const beforeFastForward = await this.inspectCheckout(target);
    if (beforeFastForward.kind !== "ready") {
      return withEvidence(
        beforeFastForward.result,
        revisionEvidence(target, "preflight", "checkout-changed-after-fetch", {
          fetched: true,
        }),
      );
    }
    if (beforeFastForward.currentSha !== initial.currentSha) {
      return blockedResult(
        "Managed checkout changed during reconciliation",
        "preflight",
        target.id,
        "checkout-changed-during-reconciliation",
        { fetched: true },
      );
    }

    const ancestor = await this.runGit(target, [
      "merge-base",
      "--is-ancestor",
      "HEAD",
      revision.sha,
    ]);
    if (ancestor === undefined) {
      return failedResult(
        "Managed checkout ancestry could not be checked",
        "not-sent",
        revisionEvidence(target, "fast-forward", "ancestry-check-failed", {
          fetched: true,
        }),
      );
    }
    if (ancestor.exitCode === 1) {
      return blockedResult(
        "Managed checkout diverges from the approved revision",
        "fast-forward",
        target.id,
        "checkout-diverged",
        { fetched: true },
      );
    }
    if (ancestor.exitCode !== 0) {
      return failedResult(
        "Managed checkout ancestry could not be checked",
        "not-sent",
        revisionEvidence(target, "fast-forward", "ancestry-check-failed", {
          fetched: true,
        }),
      );
    }

    const fastForward = await this.runGit(target, [
      "merge",
      "--ff-only",
      "--no-edit",
      revision.sha,
    ]);
    if (fastForward === undefined || fastForward.exitCode !== 0) {
      return failedResult(
        "Managed checkout fast-forward failed",
        "unknown",
        revisionEvidence(target, "fast-forward", "fast-forward-failed", {
          fetched: true,
        }),
      );
    }
    const fastForwardHead = await this.readGitOutput(target, [
      "rev-parse",
      "--verify",
      "HEAD^{commit}",
    ]);
    if (fastForwardHead !== revision.sha) {
      return blockedResult(
        "Managed checkout did not reach the approved revision",
        "fast-forward",
        target.id,
        "fast-forward-not-exact",
        {
          fetched: true,
          ...(fastForwardHead === undefined
            ? {}
            : { actualRevision: fastForwardHead }),
        },
        "sent",
      );
    }

    return this.warmAndVerify(
      target,
      revision.sha,
      operation,
      operationRequest,
      true,
    );
  }

  private async verifyLocalAncestry(
    target: HostTargetConfig,
    currentRevision: string,
    approvedRevision: string,
  ): Promise<ActionExecutionResult | ApprovedGitTransport> {
    const configuredRemoteUrl = await this.readGitOutput(target, [
      "remote",
      "get-url",
      target.remote,
    ]);
    const remoteTransport = approvedGitTransport(configuredRemoteUrl);
    if (remoteTransport === undefined) {
      return failedResult(
        "Managed repository remote transport is not approved",
        "not-sent",
        revisionEvidence(target, "preflight", "remote-transport-unsupported"),
      );
    }
    if (
      remoteTransport.protocol === "ssh" &&
      this.sshExecutable === undefined
    ) {
      return failedResult(
        "Managed repository SSH executable is not trusted",
        "not-sent",
        revisionEvidence(target, "preflight", "ssh-executable-unavailable"),
      );
    }

    let probeParent: string;
    let probePath: string;
    try {
      probeParent = mkdtempSync(join(tmpdir(), "conduit-ancestry-probe-"));
      probePath = join(probeParent, "repo");
    } catch {
      return failedResult(
        "Managed repository ancestry probe could not be created",
        "not-sent",
        revisionEvidence(target, "preflight", "ancestry-probe-failed"),
      );
    }

    try {
      const cloned = await this.runGitAt(
        probeParent,
        [
          "clone",
          "--shared",
          "--dissociate",
          "--no-checkout",
          "--no-tags",
          "--",
          target.checkoutPath,
          probePath,
        ],
        "origin",
      );
      if (cloned === undefined || cloned.exitCode !== 0) {
        return failedResult(
          "Managed repository ancestry probe could not be cloned",
          "not-sent",
          revisionEvidence(target, "preflight", "ancestry-probe-failed"),
        );
      }

      const clonedRevision = await this.readGitOutputAt(
        probePath,
        ["rev-parse", "--verify", "HEAD^{commit}"],
        "origin",
      );
      if (clonedRevision !== currentRevision) {
        return blockedResult(
          "Managed checkout changed while ancestry was being checked",
          "preflight",
          target.id,
          "checkout-changed-during-reconciliation",
        );
      }

      const probeRef = "refs/heads/conduit-ancestry-probe";
      const fetched = await this.runGitAt(
        probePath,
        [
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--",
          remoteTransport.url,
          `refs/heads/${target.defaultBranch}:${probeRef}`,
        ],
        "origin",
      );
      if (fetched === undefined || fetched.exitCode !== 0) {
        return failedResult(
          "Managed repository ancestry probe fetch failed",
          "not-sent",
          revisionEvidence(target, "preflight", "ancestry-probe-failed"),
        );
      }

      const fetchedRevision = await this.readGitOutputAt(
        probePath,
        ["rev-parse", "--verify", `${probeRef}^{commit}`],
        "origin",
      );
      if (fetchedRevision !== approvedRevision) {
        return blockedResult(
          "Managed repository changed while ancestry was being checked",
          "preflight",
          target.id,
          "remote-revision-changed",
          {
            approvedRevision,
            ...(fetchedRevision === undefined ? {} : { fetchedRevision }),
          },
        );
      }

      const ancestor = await this.runGitAt(
        probePath,
        ["merge-base", "--is-ancestor", currentRevision, approvedRevision],
        "origin",
      );
      if (ancestor === undefined) {
        return failedResult(
          "Managed checkout ancestry could not be checked",
          "not-sent",
          revisionEvidence(target, "fast-forward", "ancestry-check-failed"),
        );
      }
      if (ancestor.exitCode === 1) {
        return blockedResult(
          "Managed checkout diverges from the approved revision",
          "fast-forward",
          target.id,
          "checkout-diverged",
          { ancestryProbed: true },
        );
      }
      if (ancestor.exitCode !== 0) {
        return failedResult(
          "Managed checkout ancestry could not be checked",
          "not-sent",
          revisionEvidence(target, "fast-forward", "ancestry-check-failed"),
        );
      }
      return remoteTransport;
    } finally {
      try {
        rmSync(probeParent, { recursive: true, force: true });
      } catch {
        // The probe contains only disposable Git objects; reconciliation remains fail-closed.
      }
    }
  }

  private async warmAndVerify(
    target: HostTargetConfig,
    revision: string,
    operation: ProjectOperation,
    operationRequest: ProjectOperationRequest,
    changed: boolean,
  ): Promise<ActionExecutionResult> {
    let warmResult: ProjectOperationResult;
    try {
      warmResult = await operation.warm(operationRequest);
    } catch {
      const postWarmFailure = await this.verifyPostWarm(target, revision);
      return (
        postWarmFailure ??
        failedResult(
          "Project warm-up failed after checkout reconciliation",
          "sent",
          revisionEvidence(target, "warm-up", "warm-up-failed", {
            approvedRevision: revision,
            changed,
            fastForwarded: changed,
          }),
        )
      );
    }
    if (!isProjectOperationResult(warmResult)) {
      const postWarmFailure = await this.verifyPostWarm(target, revision);
      return (
        postWarmFailure ??
        failedResult(
          "Project warm-up returned an invalid result",
          "sent",
          revisionEvidence(target, "warm-up", "invalid-warm-up-result", {
            approvedRevision: revision,
            changed,
            fastForwarded: changed,
          }),
        )
      );
    }
    const warmupEvidence =
      warmResult.evidence === undefined
        ? {}
        : { warmupEvidence: warmResult.evidence };
    if (warmResult.status !== "succeeded") {
      const postWarmFailure = await this.verifyPostWarm(target, revision);
      return postWarmFailure === undefined
        ? failedResult(
            warmResult.summary,
            "sent",
            revisionEvidence(target, "warm-up", "warm-up-failed", {
              approvedRevision: revision,
              changed,
              fastForwarded: changed,
              ...warmupEvidence,
            }),
          )
        : withEvidence(postWarmFailure, warmupEvidence);
    }

    const postWarm = await this.verifyPostWarm(target, revision);
    if (postWarm !== undefined) {
      return withEvidence(postWarm, warmupEvidence);
    }
    return this.restartAndComplete(
      target,
      revision,
      operationRequest,
      changed,
      warmupEvidence,
    );
  }

  private async restartAndComplete(
    target: HostTargetConfig,
    revision: string,
    operationRequest: ProjectOperationRequest,
    changed: boolean,
    warmupEvidence: JsonObject,
  ): Promise<ActionExecutionResult> {
    if (!changed) {
      return succeededResult(
        "Managed checkout already matched the approved revision and was warmed",
        "sent",
        revisionEvidence(target, "complete", undefined, {
          approvedRevision: revision,
          changed: false,
          fastForwarded: false,
          warmed: true,
          postWarmClean: true,
          restarted: false,
          ...warmupEvidence,
        }),
      );
    }
    if (target.herdrSession === undefined) {
      return succeededResult(
        "Managed checkout fast-forwarded and warmed",
        "sent",
        revisionEvidence(target, "complete", undefined, {
          approvedRevision: revision,
          changed,
          fastForwarded: changed,
          warmed: true,
          postWarmClean: true,
          restarted: false,
          ...warmupEvidence,
        }),
      );
    }
    if (this.sessionRestarter === undefined) {
      return failedResult(
        "Declared Herdr session could not be restarted",
        "sent",
        revisionEvidence(target, "restart", "session-restarter-unavailable", {
          approvedRevision: revision,
          changed,
          fastForwarded: changed,
          warmed: true,
          postWarmClean: true,
          restarted: false,
          ...warmupEvidence,
        }),
      );
    }

    const restartRequest: ProjectSessionRestartRequest = operationRequest;
    let restartResult: ProjectOperationResult;
    try {
      restartResult = await this.sessionRestarter.restart(restartRequest);
    } catch {
      return failedResult(
        "Declared Herdr session restart failed",
        "sent",
        revisionEvidence(target, "restart", "session-restart-failed", {
          approvedRevision: revision,
          changed,
          fastForwarded: changed,
          warmed: true,
          postWarmClean: true,
          restarted: false,
          ...warmupEvidence,
        }),
      );
    }
    if (!isProjectOperationResult(restartResult)) {
      return failedResult(
        "Declared Herdr session restart returned an invalid result",
        "sent",
        revisionEvidence(target, "restart", "invalid-session-restart-result", {
          approvedRevision: revision,
          changed,
          fastForwarded: changed,
          warmed: true,
          postWarmClean: true,
          restarted: false,
          ...warmupEvidence,
        }),
      );
    }
    const restartEvidence =
      restartResult.evidence === undefined
        ? {}
        : { restartEvidence: restartResult.evidence };
    if (restartResult.status !== "succeeded") {
      return failedResult(
        restartResult.summary,
        "sent",
        revisionEvidence(target, "restart", "session-restart-failed", {
          approvedRevision: revision,
          changed,
          fastForwarded: changed,
          warmed: true,
          postWarmClean: true,
          restarted: false,
          ...warmupEvidence,
          ...restartEvidence,
        }),
      );
    }
    return succeededResult(
      "Managed checkout fast-forwarded, warmed, and session restarted",
      "sent",
      revisionEvidence(target, "complete", undefined, {
        approvedRevision: revision,
        changed,
        fastForwarded: changed,
        warmed: true,
        postWarmClean: true,
        restarted: true,
        ...warmupEvidence,
        ...restartEvidence,
      }),
    );
  }

  private async verifyPostWarm(
    target: HostTargetConfig,
    revision: string,
  ): Promise<ActionExecutionResult | undefined> {
    const head = await this.readGitOutput(target, [
      "rev-parse",
      "--verify",
      "HEAD^{commit}",
    ]);
    if (head !== revision) {
      return blockedResult(
        "Project warm-up changed the checkout revision",
        "post-warm-verification",
        target.id,
        "revision-changed-after-warm-up",
        {
          approvedRevision: revision,
          ...(head === undefined ? {} : { actualRevision: head }),
        },
        "sent",
      );
    }
    for (const args of [
      ["diff", "--quiet", "--"],
      ["diff", "--cached", "--quiet", "--"],
    ] as const) {
      const diff = await this.runGit(target, args);
      if (diff === undefined) {
        return failedResult(
          "Repository diff verification failed",
          "sent",
          revisionEvidence(
            target,
            "post-warm-verification",
            "diff-check-failed",
          ),
        );
      }
      if (diff.exitCode === 1) {
        return blockedResult(
          "Project warm-up produced a repository diff",
          "post-warm-verification",
          target.id,
          "repository-diff-after-warm-up",
          { approvedRevision: revision },
          "sent",
        );
      }
      if (diff.exitCode !== 0) {
        return failedResult(
          "Repository diff verification failed",
          "sent",
          revisionEvidence(
            target,
            "post-warm-verification",
            "diff-check-failed",
          ),
        );
      }
    }
    const status = await this.runGit(target, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]);
    if (status === undefined || status.exitCode !== 0) {
      return failedResult(
        "Repository status verification failed",
        "sent",
        revisionEvidence(
          target,
          "post-warm-verification",
          "status-check-failed",
        ),
      );
    }
    if (status.stdout.trim().length > 0) {
      return blockedResult(
        "Project warm-up left tracked or untracked changes",
        "post-warm-verification",
        target.id,
        "repository-diff-after-warm-up",
        { approvedRevision: revision },
        "sent",
      );
    }
    return undefined;
  }

  private async inspectCheckout(
    target: HostTargetConfig,
  ): Promise<CheckoutInspection> {
    const status = await this.runGit(target, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]);
    if (status === undefined || status.exitCode !== 0) {
      return {
        kind: "failed",
        result: failedResult(
          "Managed checkout status could not be inspected",
          "not-sent",
          revisionEvidence(target, "preflight", "status-check-failed"),
        ),
      };
    }
    if (status.stdout.trim().length > 0) {
      return {
        kind: "blocked",
        result: blockedResult(
          "Managed checkout contains tracked or untracked changes",
          "preflight",
          target.id,
          "checkout-dirty",
        ),
      };
    }

    const branch = await this.readGitOutput(target, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "HEAD",
    ]);
    if (branch !== target.defaultBranch) {
      return {
        kind: "blocked",
        result: blockedResult(
          "Managed checkout is not on its configured default branch",
          "preflight",
          target.id,
          branch === undefined
            ? "checkout-detached"
            : "checkout-branch-mismatch",
        ),
      };
    }

    const currentSha = await this.readGitOutput(target, [
      "rev-parse",
      "--verify",
      "HEAD^{commit}",
    ]);
    if (currentSha === undefined || !SAFE_REVISION.test(currentSha)) {
      return {
        kind: "failed",
        result: failedResult(
          "Managed checkout revision could not be inspected",
          "not-sent",
          revisionEvidence(target, "preflight", "head-check-failed"),
        ),
      };
    }

    for (const marker of GIT_OPERATION_MARKERS) {
      const markerPath = await this.readGitOutput(target, [
        "rev-parse",
        "--git-path",
        marker,
      ]);
      if (markerPath === undefined) {
        return {
          kind: "failed",
          result: failedResult(
            "Managed checkout Git-operation state could not be inspected",
            "not-sent",
            revisionEvidence(target, "preflight", "git-operation-check-failed"),
          ),
        };
      }
      let markerExists: boolean;
      try {
        markerExists = this.fileSystem.exists(
          resolve(target.checkoutPath, markerPath),
        );
      } catch {
        return {
          kind: "failed",
          result: failedResult(
            "Managed checkout Git-operation state could not be inspected",
            "not-sent",
            revisionEvidence(target, "preflight", "git-operation-check-failed"),
          ),
        };
      }
      if (markerExists) {
        return {
          kind: "blocked",
          result: blockedResult(
            "Managed checkout has an in-progress Git operation",
            "preflight",
            target.id,
            "git-operation-in-progress",
          ),
        };
      }
    }

    return { kind: "ready", currentSha };
  }

  private async readGitOutput(
    target: HostTargetConfig,
    args: readonly string[],
  ): Promise<string | undefined> {
    return this.readGitOutputAt(target.checkoutPath, args, target.remote);
  }

  private async readGitOutputAt(
    cwd: string,
    args: readonly string[],
    remoteName: string | undefined = undefined,
  ): Promise<string | undefined> {
    const result = await this.runGitAt(cwd, args, remoteName);
    if (result === undefined || result.exitCode !== 0) {
      return undefined;
    }
    const output = result.stdout.trim();
    return output.length === 0 ? undefined : output;
  }

  private async inspectGitConfiguration(
    target: HostTargetConfig,
  ): Promise<GitConfigurationStatus | undefined> {
    let worktreeConfigEnabled = false;
    for (const scope of ["local", "worktree"] as const) {
      if (scope === "worktree" && !worktreeConfigEnabled) {
        continue;
      }
      const result = await this.runGitAt(
        target.checkoutPath,
        [
          "config",
          `--${scope}`,
          "--no-includes",
          "--null",
          "--get-regexp",
          ".*",
        ],
        target.remote,
      );
      if (result === undefined) {
        return undefined;
      }
      if (result.exitCode === 1) {
        continue;
      }
      if (result.exitCode !== 0) {
        return undefined;
      }
      const unsafeReason = unsafeGitConfigurationReason(result.stdout);
      if (unsafeReason !== undefined) {
        return unsafeReason;
      }
      if (
        scope === "local" &&
        hasGitConfigValue(result.stdout, "extensions.worktreeconfig", [
          "true",
          "yes",
          "on",
          "1",
        ])
      ) {
        worktreeConfigEnabled = true;
      }
    }
    return "safe";
  }

  private async runGit(
    target: HostTargetConfig,
    args: readonly string[],
  ): Promise<ProcessResult | undefined> {
    return this.runGitAt(target.checkoutPath, args, target.remote);
  }

  private async runGitAt(
    cwd: string,
    args: readonly string[],
    remoteName: string | undefined = undefined,
  ): Promise<ProcessResult | undefined> {
    try {
      const result = await this.processRunner.run({
        command: "git",
        args: [
          ...SAFE_GIT_CONFIG_ARGS,
          ...(remoteName === undefined
            ? []
            : [
                "-c",
                `remote.${remoteName}.uploadpack=git-upload-pack`,
                "-c",
                `remote.${remoteName}.receivepack=git-receive-pack`,
                "-c",
                `remote.${remoteName}.proxy=`,
              ]),
          ...(this.sshExecutable === undefined
            ? []
            : ["-c", `core.sshCommand=${this.sshExecutable}`]),
          ...args,
        ],
        cwd,
        env: undefined,
      });
      if (
        !Number.isSafeInteger(result.exitCode) ||
        typeof result.stdout !== "string" ||
        typeof result.stderr !== "string"
      ) {
        return undefined;
      }
      return result;
    } catch {
      return undefined;
    }
  }
}

type CheckoutInspection =
  | { readonly kind: "ready"; readonly currentSha: string }
  | {
      readonly kind: "blocked" | "failed";
      readonly result: ActionExecutionResult;
    };

type GitConfigurationStatus =
  | "safe"
  | "git-config-command-unsupported"
  | "git-url-rewrite-unsupported";

function unsafeGitConfigurationReason(
  output: string,
): Exclude<GitConfigurationStatus, "safe"> | undefined {
  let commandReason: Exclude<GitConfigurationStatus, "safe"> | undefined;
  for (const entry of output.split("\0")) {
    if (entry.length === 0) {
      continue;
    }
    const separator = entry.indexOf("\n");
    if (separator < 0) {
      return "git-config-command-unsupported";
    }
    const key = entry.slice(0, separator).trim().toLowerCase();
    const value = entry.slice(separator + 1);
    if (isGitUrlRewriteKey(key)) {
      return "git-url-rewrite-unsupported";
    }
    if (isCommandBearingGitConfiguration(key, value)) {
      commandReason = "git-config-command-unsupported";
    }
  }
  return commandReason;
}

function hasGitConfigValue(
  output: string,
  expectedKey: string,
  expectedValues: readonly string[],
): boolean {
  const expected = new Set(expectedValues);
  return output.split("\0").some((entry) => {
    const separator = entry.indexOf("\n");
    if (separator < 0) {
      return false;
    }
    return (
      entry.slice(0, separator).trim().toLowerCase() === expectedKey &&
      expected.has(
        entry
          .slice(separator + 1)
          .trim()
          .toLowerCase(),
      )
    );
  });
}

function isGitUrlRewriteKey(key: string): boolean {
  return /^url\..*\.(insteadof|pushinsteadof)$/.test(key);
}

function isCommandBearingGitConfiguration(key: string, value: string): boolean {
  const hasValue = value.trim().length > 0;
  if (
    key === "include.path" ||
    /^includeif\..+\.path$/.test(key) ||
    key === "diff.external" ||
    /^filter\..+\.(clean|smudge|process)$/.test(key) ||
    /^diff\..+\.(command|textconv)$/.test(key) ||
    /^merge\..+\.(driver|command)$/.test(key) ||
    /^credential(?:\..+)?\.helper$/.test(key) ||
    (/^submodule\..+\.update$/.test(key) && value.trimStart().startsWith("!"))
  ) {
    return hasValue;
  }
  const remoteMatch =
    /^remote\..+\.(helper|uploadpack|receivepack|proxy|vcs)$/.exec(key);
  if (remoteMatch === null || !hasValue) {
    return false;
  }
  const suffix = remoteMatch[1];
  return !(
    (suffix === "uploadpack" && value.trim() === "git-upload-pack") ||
    (suffix === "receivepack" && value.trim() === "git-receive-pack") ||
    (suffix === "proxy" && value.trim() === "none") ||
    (suffix === "vcs" && value.trim() === "git")
  );
}

function providerForTarget(
  target: HostTargetConfig,
  githubRevisionProvider: RepositoryRevisionProvider | undefined,
  forgejoRevisionProvider: RepositoryRevisionProvider | undefined,
): RepositoryRevisionProvider | undefined {
  return target.provider === "github"
    ? githubRevisionProvider
    : forgejoRevisionProvider;
}

async function resolveCredential(
  target: HostTargetConfig,
  secretResolver: SecretResolver | undefined,
  forgejoSecretResolver: SecretResolver | undefined,
): Promise<
  | { readonly ok: true; readonly credential: string | undefined }
  | { readonly ok: false }
> {
  if (target.secretRef === undefined) {
    return { ok: true, credential: undefined };
  }
  const resolver =
    target.provider === "github" ? secretResolver : forgejoSecretResolver;
  if (resolver === undefined) {
    return { ok: false };
  }
  try {
    const credential = await resolver.resolve(target.secretRef);
    return typeof credential === "string" && credential.trim().length > 0
      ? { ok: true, credential }
      : { ok: false };
  } catch {
    return { ok: false };
  }
}

function findProjectOperation(
  operations:
    | ReadonlyMap<string, ProjectOperation>
    | Readonly<Record<string, ProjectOperation>>,
  name: string,
): ProjectOperation | undefined {
  if (operations instanceof Map) {
    return operations.get(name);
  }
  return (operations as Readonly<Record<string, ProjectOperation>>)[name];
}

function hostTargetFromInput(
  input: JsonObject,
  actionTargetId: string,
): HostTargetConfig | undefined {
  if (input.targetId !== actionTargetId || !isRecord(input.target)) {
    return undefined;
  }
  const snapshot = input.target;
  const id = snapshot.id;
  const provider = snapshot.provider;
  const repository = snapshot.repository;
  const checkoutPath = snapshot.checkoutPath;
  const defaultBranch = snapshot.defaultBranch;
  const remote = snapshot.remote;
  const warmupOperation = snapshot.warmupOperation;
  const herdrSession = snapshot.herdrSession;
  const secretRef = snapshot.secretRef;
  if (
    typeof id !== "string" ||
    typeof repository !== "string" ||
    typeof checkoutPath !== "string" ||
    typeof defaultBranch !== "string" ||
    typeof remote !== "string" ||
    typeof warmupOperation !== "string"
  ) {
    return undefined;
  }
  if (id !== actionTargetId) {
    return undefined;
  }
  if (provider !== "github" && provider !== "forgejo") {
    return undefined;
  }
  if (herdrSession !== undefined && typeof herdrSession !== "string") {
    return undefined;
  }
  if (secretRef !== undefined && typeof secretRef !== "string") {
    return undefined;
  }
  return {
    id,
    provider,
    repository,
    checkoutPath,
    defaultBranch,
    remote,
    warmupOperation,
    herdrSession,
    secretRef,
  };
}

function validateTarget(target: HostTargetConfig): string | undefined {
  if (typeof target.id !== "string" || target.id.trim().length === 0) {
    return "unsafe-target-id";
  }
  if (target.provider !== "github" && target.provider !== "forgejo") {
    return "unsafe-provider";
  }
  if (
    typeof target.checkoutPath !== "string" ||
    !isAbsolute(target.checkoutPath) ||
    resolve(target.checkoutPath) === parsePath(target.checkoutPath).root
  ) {
    return "unsafe-checkout-path";
  }
  if (
    typeof target.remote !== "string" ||
    !SAFE_REMOTE_NAME.test(target.remote)
  ) {
    return "unsafe-remote";
  }
  if (
    typeof target.defaultBranch !== "string" ||
    !SAFE_BRANCH_NAME.test(target.defaultBranch) ||
    !isSafeGitBranch(target.defaultBranch)
  ) {
    return "unsafe-default-branch";
  }
  const boundedTargetValues = [
    target.id,
    target.repository,
    target.checkoutPath,
    target.defaultBranch,
    target.remote,
    target.warmupOperation,
    target.herdrSession,
    target.secretRef,
  ];
  if (
    typeof target.repository !== "string" ||
    typeof target.warmupOperation !== "string" ||
    target.repository.trim().length === 0 ||
    target.warmupOperation.trim().length === 0 ||
    boundedTargetValues.some(
      (value) =>
        value !== undefined && byteLength(value) > MAX_TARGET_STRING_BYTES,
    )
  ) {
    return "unsafe-target-value";
  }
  if (
    target.secretRef !== undefined &&
    (typeof target.secretRef !== "string" ||
      target.secretRef.trim().length === 0)
  ) {
    return "unsafe-target-secret-reference";
  }
  if (
    target.herdrSession !== undefined &&
    (typeof target.herdrSession !== "string" ||
      !SAFE_SESSION_NAME.test(target.herdrSession))
  ) {
    return "unsafe-session-name";
  }
  return undefined;
}

function matchesTargetRef(ref: string, branch: string): boolean {
  return ref === branch || ref === `refs/heads/${branch}`;
}

function isProjectOperation(value: unknown): value is ProjectOperation {
  return (
    isRecord(value) &&
    typeof value.inspect === "function" &&
    typeof value.warm === "function"
  );
}

function isProjectOperationInspection(
  value: unknown,
): value is ProjectOperationInspection {
  return (
    isRecord(value) &&
    (value.status === "idle" || value.status === "busy") &&
    (value.reason === undefined || typeof value.reason === "string")
  );
}

function isProjectOperationResult(
  value: unknown,
): value is ProjectOperationResult {
  return (
    isRecord(value) &&
    (value.status === "succeeded" || value.status === "failed") &&
    typeof value.summary === "string" &&
    (value.evidence === undefined || isRecord(value.evidence))
  );
}

function revisionEvidence(
  target: HostTargetConfig,
  stage: HostReconciliationStage,
  reason: string | undefined,
  extra: JsonObject = {},
): JsonObject {
  return {
    targetId: target.id,
    stage,
    ...(reason === undefined ? {} : { reason }),
    ...extra,
  };
}

function withEvidence(
  result: ActionExecutionResult,
  evidence: JsonObject,
): ActionExecutionResult {
  return {
    ...result,
    evidence: { ...(result.evidence ?? {}), ...evidence },
  };
}

function blockedResult(
  summary: string,
  stage: HostReconciliationStage,
  targetId: string,
  reason: string,
  extra: JsonObject = {},
  externalEffect: ActionExternalEffect = "not-sent",
): ActionExecutionResult {
  return {
    status: "blocked",
    summary,
    evidence: {
      targetId,
      stage,
      reason,
      ...extra,
    },
    externalId: undefined,
    externalEffect,
  };
}

function failedResult(
  summary: string,
  externalEffect: ActionExternalEffect,
  evidence: JsonObject,
): ActionExecutionResult {
  return {
    status: "failed",
    summary,
    evidence,
    externalId: undefined,
    externalEffect,
  };
}

function succeededResult(
  summary: string,
  externalEffect: ActionExternalEffect,
  evidence: JsonObject,
): ActionExecutionResult {
  return {
    status: "succeeded",
    summary,
    evidence,
    externalId: undefined,
    externalEffect,
  };
}

interface ProcessOutputCapture {
  readonly promise: Promise<string>;
  readonly cancel: () => void;
  readonly snapshot: () => string;
}

type SettledValue<T> =
  | { readonly done: true; readonly value: T }
  | { readonly done: false };

function captureProcessOutput(
  stream: ReadableStream<Uint8Array> | null | undefined,
  onOverflow: () => void,
): ProcessOutputCapture {
  if (stream === null || stream === undefined) {
    return {
      promise: Promise.resolve(""),
      cancel: () => undefined,
      snapshot: () => "",
    };
  }

  const reader = stream.getReader();
  const output = new Uint8Array(MAX_PROCESS_OUTPUT_BYTES);
  let length = 0;
  let cancelled = false;
  let overflowed = false;
  let resolveCancellation: ((value: string) => void) | undefined;
  const cancellation = new Promise<string>((resolve) => {
    resolveCancellation = resolve;
  });
  const snapshot = (): string =>
    new TextDecoder().decode(output.subarray(0, length));
  const read = (async (): Promise<string> => {
    try {
      while (!cancelled) {
        const chunk = await reader.read();
        if (chunk.done || cancelled) {
          break;
        }
        if (length < output.length) {
          const bytesToCopy = Math.min(
            chunk.value.byteLength,
            output.length - length,
          );
          output.set(chunk.value.subarray(0, bytesToCopy), length);
          length += bytesToCopy;
          if (bytesToCopy < chunk.value.byteLength && !overflowed) {
            overflowed = true;
            onOverflow();
          }
        } else if (!overflowed) {
          overflowed = true;
          onOverflow();
        }
      }
      return snapshot();
    } finally {
      reader.releaseLock();
    }
  })();

  return {
    promise: Promise.race([read, cancellation]),
    cancel: () => {
      if (cancelled) {
        return;
      }
      cancelled = true;
      resolveCancellation?.(snapshot());
      void reader.cancel().catch(() => undefined);
    },
    snapshot,
  };
}

async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<SettledValue<T>> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ readonly done: false }>((resolve) => {
    timeout = setTimeout(() => resolve({ done: false }), timeoutMs);
  });
  try {
    return await Promise.race([
      promise.then((value) => ({ done: true as const, value })),
      timeoutPromise,
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

function fastForwardedOnRecovery(request: ActionExecutionRequest): boolean {
  return (
    request.recovery === true &&
    request.previousOutcome?.evidence !== undefined &&
    request.previousOutcome.evidence.fastForwarded === true
  );
}

interface ApprovedGitTransport {
  readonly protocol: "file" | "https" | "ssh";
  readonly url: string;
}

function approvedGitTransport(
  value: string | undefined,
): ApprovedGitTransport | undefined {
  if (!isBoundedTransportString(value)) {
    return undefined;
  }
  if (isAbsolute(value)) {
    return { protocol: "file", url: value };
  }
  if (value.startsWith("file://")) {
    const url = approvedFileTransport(value);
    return url === undefined ? undefined : { protocol: "file", url };
  }
  if (value.startsWith("https://")) {
    const url = approvedNetworkTransport(value, "https");
    return url === undefined ? undefined : { protocol: "https", url };
  }
  if (value.startsWith("ssh://")) {
    const url = approvedNetworkTransport(value, "ssh");
    return url === undefined ? undefined : { protocol: "ssh", url };
  }
  const scp = /^(?:[A-Za-z0-9._~-]+)@([^:]+):(.+)$/.exec(value);
  if (
    scp !== null &&
    isSafeNetworkHost(scp[1] ?? "") &&
    isSafeTransportPath(scp[2] ?? "", true)
  ) {
    return { protocol: "ssh", url: value };
  }
  return undefined;
}

function isBoundedTransportString(value: string | undefined): value is string {
  if (
    value === undefined ||
    value.length === 0 ||
    value.startsWith("-") ||
    byteLength(value) > MAX_TARGET_STRING_BYTES
  ) {
    return false;
  }
  return [...value].every((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint > 0x20 && codePoint !== 0x7f;
  });
}

function approvedFileTransport(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "file:" ||
      (url.hostname !== "" && url.hostname !== "localhost") ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== "" ||
      !isAbsolute(url.pathname) ||
      !isSafeTransportPath(url.pathname, true)
    ) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

function approvedNetworkTransport(
  value: string,
  protocol: "https" | "ssh",
): string | undefined {
  try {
    const url = new URL(value);
    if (
      url.protocol !== `${protocol}:` ||
      url.hostname.length === 0 ||
      !isSafeNetworkHost(url.hostname) ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== "" ||
      (protocol === "https" && url.username !== "") ||
      (protocol === "ssh" &&
        url.username.length > 0 &&
        !/^[A-Za-z0-9._~-]+$/.test(url.username)) ||
      (url.pathname.length > 0 && !isSafeTransportPath(url.pathname, true))
    ) {
      return undefined;
    }
    if (protocol === "ssh" && url.pathname.length === 0) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

function isSafeNetworkHost(host: string): boolean {
  if (/^\[[0-9A-Fa-f:.]+\]$/.test(host)) {
    return true;
  }
  return host
    .split(".")
    .every(
      (label) =>
        label.length > 0 &&
        /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
    );
}

function isSafeTransportPath(
  value: string,
  allowLeadingSlash: boolean,
): boolean {
  if (
    value.length === 0 ||
    (!allowLeadingSlash && value.startsWith("/")) ||
    value.includes("\\") ||
    value.split("/").some((part) => part === "..")
  ) {
    return false;
  }
  return /^[A-Za-z0-9._~+/@%:=-]+$/.test(value);
}

function trustedSshExecutable(value: string | undefined): string | undefined {
  if (
    value === undefined ||
    !isAbsolute(value) ||
    !/^\/[A-Za-z0-9._+@/-]+$/.test(value) ||
    value.split("/").some((part) => part === "..")
  ) {
    return undefined;
  }
  try {
    accessSync(value, fsConstants.X_OK);
    return value;
  } catch {
    return undefined;
  }
}

function sanitizedEnvironment(
  overrides: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string> {
  const safeEnvironmentKeys = new Set([
    "HOME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "LOGNAME",
    "PATH",
    "TMPDIR",
    "USER",
    "SSH_AUTH_SOCK",
  ]);
  const environment = Object.fromEntries(
    Object.entries({ ...process.env, ...overrides }).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && safeEnvironmentKeys.has(entry[0]),
    ),
  );
  return {
    PATH: environment.PATH ?? "/usr/bin:/bin",
    HOME: environment.HOME ?? "/",
    ...environment,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "false",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
