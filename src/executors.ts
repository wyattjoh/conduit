import {
  classifyGitHubWorkflowProviderError,
  parseGitHubWorkflowDispatchResponse,
  parseGitHubWorkflowLookupResponse,
  parseGitHubWorkflowReconciliationResponse,
} from "./github.ts";

import type {
  ActionExecutionRequest,
  ActionExecutionResult,
  ActionExecutor,
  ActionExternalEffect,
  GitHubWorkflowDispatchRequest,
  GitHubWorkflowDispatchResponse,
  GitHubWorkflowProvider,
  GitHubWorkflowReconciliationRequest,
  GitHubWorkflowReconciliationResponse,
  JsonObject,
  RecordingInvocation,
  SecretResolver,
  WorkflowInputs,
} from "./types.ts";

const MAX_WORKFLOW_INPUTS_BYTES = 8_192;

/**
 * A deterministic executor that records each action invocation in memory.
 *
 * This is the bootstrap adapter and the public test seam for durable execution. The ledger,
 * rather than this in-memory list, remains authoritative for restart recovery.
 */
export class RecordingActionExecutor implements ActionExecutor {
  private readonly recordedInvocations: RecordingInvocation[] = [];

  /**
   * Return invocations observed by this executor instance.
   *
   * @returns A read-only copy of the invocation history.
   */
  get invocations(): readonly RecordingInvocation[] {
    return [...this.recordedInvocations];
  }

  /**
   * Record one action invocation and return a bounded success result.
   *
   * @param request Leased action request supplied by the application.
   * @returns A successful result containing the action label and event identity.
   */
  async execute(
    request: ActionExecutionRequest,
  ): Promise<ActionExecutionResult> {
    this.recordedInvocations.push({
      planId: request.planId,
      eventKey: request.event.eventKey,
      label: request.action.label,
      startedAt: request.startedAt,
    });

    return {
      status: "succeeded",
      summary: `${request.action.label}: ${request.event.eventKey}`,
      evidence: {
        planId: request.planId,
        eventKey: request.event.eventKey,
      },
      externalId: undefined,
      externalEffect: undefined,
    };
  }
}

/**
 * Executes one configured GitHub workflow-dispatch action through injected runtime boundaries.
 *
 * The provider and secret resolver are deliberately supplied at construction time. No provider
 * implementation or credential lookup is embedded in the portable Conduit core.
 */
export class GitHubWorkflowDispatchExecutor implements ActionExecutor {
  private readonly provider: GitHubWorkflowProvider;
  private readonly secretResolver: SecretResolver;

  /**
   * Create a GitHub workflow-dispatch executor.
   *
   * @param provider Injected GitHub workflow mutation and reconciliation boundary.
   * @param secretResolver Execution-time named-secret resolver.
   */
  constructor(
    provider: GitHubWorkflowProvider,
    secretResolver: SecretResolver,
  ) {
    this.provider = provider;
    this.secretResolver = secretResolver;
  }

  /**
   * Resolve the configured credential, then discover, reconcile, or dispatch the workflow.
   *
   * @param request Leased action request supplied by the durable application worker.
   * @returns A bounded result that records whether the external effect is known.
   */
  async execute(
    request: ActionExecutionRequest,
  ): Promise<ActionExecutionResult> {
    if (request.action.kind !== "workflow-dispatch") {
      return failedResult(
        "GitHub workflow executor received another action kind",
        "not-sent",
      );
    }

    let credential: string;
    try {
      credential = await this.secretResolver.resolve(request.action.secretRef);
    } catch {
      return failedResult(
        "GitHub workflow credential could not be resolved",
        "not-sent",
        { reason: "credential-unavailable" },
      );
    }
    if (typeof credential !== "string" || credential.trim().length === 0) {
      return failedResult(
        "GitHub workflow credential could not be resolved",
        "not-sent",
        { reason: "credential-unavailable" },
      );
    }

    const inputs = resolveWorkflowInputs(request);
    if (inputs === undefined) {
      return failedResult(
        "GitHub workflow inputs exceeded the execution bound",
        "not-sent",
        { reason: "inputs-too-large" },
      );
    }

    const providerRequest: GitHubWorkflowDispatchRequest = {
      planId: request.planId,
      attemptId: request.attemptId,
      event: request.event,
      repository: request.action.repository,
      workflow: request.action.workflow,
      ref: request.action.ref,
      inputs,
      idempotencyKey: request.planId,
      credential,
    };

    if (request.recovery) {
      const recovered = await this.reconcile(
        providerRequest,
        request.previousOutcome?.externalId,
      );
      if (recovered.status === "found") {
        return succeededResult(
          "GitHub workflow dispatch was confirmed during reconciliation",
          recovered.externalId ?? request.previousOutcome?.externalId,
          { reconciled: true },
        );
      }
      if (recovered.status === "unknown") {
        return recoveredResult(
          "GitHub workflow dispatch remains uncertain",
          request.previousOutcome?.externalId,
        );
      }
    }

    const workflowCheck = await this.checkWorkflow(providerRequest);
    if (workflowCheck === "not-found") {
      return failedResult(
        "Configured GitHub workflow was not found",
        "not-sent",
        { reason: "workflow-not-found" },
      );
    }
    if (workflowCheck === "unknown") {
      return failedResult(
        "GitHub workflow could not be confirmed",
        "not-sent",
        { reason: "workflow-check-failed" },
      );
    }

    return this.dispatch(providerRequest);
  }

  private async checkWorkflow(
    request: GitHubWorkflowDispatchRequest,
  ): Promise<"found" | "not-found" | "unknown"> {
    const lookupRequest = {
      repository: request.repository,
      workflow: request.workflow,
      ref: request.ref,
      credential: request.credential,
    };
    try {
      const response = parseGitHubWorkflowLookupResponse(
        await this.provider.getWorkflow(lookupRequest),
      );
      return response.exists ? "found" : "not-found";
    } catch {
      return "unknown";
    }
  }

  private async dispatch(
    request: GitHubWorkflowDispatchRequest,
  ): Promise<ActionExecutionResult> {
    let response: GitHubWorkflowDispatchResponse;
    try {
      response = parseGitHubWorkflowDispatchResponse(
        await this.provider.dispatch(request),
      );
    } catch (error) {
      const classified = classifyGitHubWorkflowProviderError(error);
      if (classified.externalEffect === "not-sent") {
        return failedResult(
          "GitHub workflow dispatch was not sent",
          "not-sent",
          { reason: classified.kind },
        );
      }
      return this.reconcileUncertain(request, undefined);
    }

    if (response.effect === "sent") {
      return succeededResult(
        "GitHub workflow dispatch was accepted",
        response.externalId,
        { dispatched: true },
      );
    }
    if (response.effect === "not-sent") {
      return failedResult("GitHub workflow dispatch was not sent", "not-sent", {
        reason: "provider-rejected",
      });
    }
    return this.reconcileUncertain(request, response.externalId);
  }

  private async reconcileUncertain(
    request: GitHubWorkflowDispatchRequest,
    externalId: string | undefined,
  ): Promise<ActionExecutionResult> {
    const response = await this.reconcile(request, externalId);
    if (response.status === "found") {
      return succeededResult(
        "GitHub workflow dispatch was confirmed during reconciliation",
        response.externalId ?? externalId,
        { reconciled: true },
      );
    }
    if (response.status === "not-found") {
      return failedResult(
        "GitHub workflow dispatch was not found after an uncertain request",
        "not-sent",
        { reconciled: "not-found" },
        externalId,
      );
    }
    return recoveredResult(
      "GitHub workflow dispatch outcome is uncertain",
      response.externalId ?? externalId,
    );
  }

  private async reconcile(
    request: GitHubWorkflowDispatchRequest,
    externalId: string | undefined,
  ): Promise<GitHubWorkflowReconciliationResponse> {
    const reconciliationRequest: GitHubWorkflowReconciliationRequest = {
      ...request,
      externalId,
    };
    try {
      return parseGitHubWorkflowReconciliationResponse(
        await this.provider.reconcile(reconciliationRequest),
      );
    } catch {
      return { status: "unknown", externalId: undefined };
    }
  }
}

/**
 * Default action registry used when an application does not receive a custom executor.
 */
export class DefaultActionExecutor implements ActionExecutor {
  private readonly recording = new RecordingActionExecutor();
  private readonly workflow: GitHubWorkflowDispatchExecutor | undefined;

  /**
   * Create the default executor registry.
   *
   * @param provider GitHub workflow provider, or undefined when workflow actions are unavailable.
   * @param secretResolver Runtime secret resolver, or undefined when workflow actions are unavailable.
   */
  constructor(
    provider: GitHubWorkflowProvider | undefined,
    secretResolver: SecretResolver | undefined,
  ) {
    this.workflow =
      provider === undefined || secretResolver === undefined
        ? undefined
        : new GitHubWorkflowDispatchExecutor(provider, secretResolver);
  }

  /**
   * Dispatch a leased action to its configured implementation.
   *
   * @param request Leased action request supplied by the application.
   * @returns A bounded action result.
   */
  execute(request: ActionExecutionRequest): Promise<ActionExecutionResult> {
    if (request.action.kind === "record") {
      return this.recording.execute(request);
    }
    if (this.workflow === undefined) {
      return Promise.resolve(
        failedResult("GitHub workflow provider is not configured", "not-sent", {
          reason: "provider-unavailable",
        }),
      );
    }
    return this.workflow.execute(request);
  }
}

function resolveWorkflowInputs(
  request: ActionExecutionRequest,
): WorkflowInputs | undefined {
  if (request.action.kind !== "workflow-dispatch") {
    return undefined;
  }
  const values: Record<string, string> = {};
  const eventValues: Record<string, string> = {
    eventKey: request.event.eventKey,
    sourceId: request.event.sourceId,
    provider: request.event.provider,
    repository: request.event.repository,
    ref: request.event.ref,
    sha: request.event.sha,
    state: request.event.state,
  };
  const placeholder =
    /\$\{(?:event\.)?(eventKey|sourceId|provider|repository|ref|sha|state)\}|\{\{(?:event\.)?(eventKey|sourceId|provider|repository|ref|sha|state)\}\}/g;

  for (const [name, value] of Object.entries(request.action.inputs)) {
    const resolved = value.replace(
      placeholder,
      (
        _match: string,
        dollarName: string | undefined,
        braceName: string | undefined,
      ) => eventValues[dollarName ?? braceName ?? ""] ?? "",
    );
    if (Buffer.byteLength(resolved, "utf8") > 1_024) {
      return undefined;
    }
    values[name] = resolved;
  }
  try {
    if (
      Buffer.byteLength(JSON.stringify(values), "utf8") >
      MAX_WORKFLOW_INPUTS_BYTES
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return values;
}

function succeededResult(
  summary: string,
  externalId: string | undefined,
  evidence: JsonObject,
): ActionExecutionResult {
  return {
    status: "succeeded",
    summary,
    evidence,
    externalId,
    externalEffect: "sent",
  };
}

function failedResult(
  summary: string,
  externalEffect: ActionExternalEffect,
  evidence: JsonObject | undefined = undefined,
  externalId: string | undefined = undefined,
): ActionExecutionResult {
  return {
    status: "failed",
    summary,
    evidence,
    externalId,
    externalEffect,
  };
}

function recoveredResult(
  summary: string,
  externalId: string | undefined = undefined,
): ActionExecutionResult {
  return failedResult(
    summary,
    "unknown",
    { reconciled: "unknown" },
    externalId,
  );
}
