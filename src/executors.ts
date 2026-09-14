import {
  classifyWorkflowProviderError,
  parseWorkflowDispatchResponse,
  parseWorkflowLookupResponse,
  parseWorkflowReconciliationResponse,
} from "./workflows.ts";

import { HostReconciliationExecutor } from "./reconciliation.ts";
import type { HostReconciliationExecutorOptions } from "./reconciliation.ts";
import type {
  ActionExecutionRequest,
  ActionExecutionResult,
  ActionExecutor,
  ActionExternalEffect,
  JsonObject,
  RecordingInvocation,
  SecretResolver,
  WorkflowDispatchRequest,
  WorkflowDispatchResponse,
  WorkflowProvider,
  WorkflowProviderName,
  WorkflowReconciliationRequest,
  WorkflowReconciliationResponse,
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
 * Executes one configured workflow-dispatch action through provider-neutral runtime boundaries.
 *
 * The provider and secret resolver are deliberately supplied at construction time. No provider
 * implementation or credential lookup is embedded in the portable Conduit core.
 */
export class WorkflowDispatchExecutor implements ActionExecutor {
  private readonly provider: WorkflowProvider;
  private readonly secretResolver: SecretResolver;
  private readonly providerName: WorkflowProviderName;

  /**
   * Create a workflow-dispatch executor for one forge provider.
   *
   * @param provider Injected workflow mutation and reconciliation boundary.
   * @param secretResolver Execution-time named-secret resolver for this provider.
   * @param providerName Provider selected by this executor.
   */
  constructor(
    provider: WorkflowProvider,
    secretResolver: SecretResolver,
    providerName: WorkflowProviderName = "github",
  ) {
    this.provider = provider;
    this.secretResolver = secretResolver;
    this.providerName = providerName;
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
    const providerLabel = workflowProviderLabel(this.providerName);
    if (request.action.kind !== "workflow-dispatch") {
      return failedResult(
        `${providerLabel} workflow executor received another action kind`,
        "not-sent",
      );
    }
    if (request.action.provider !== this.providerName) {
      return failedResult(
        `${providerLabel} workflow executor received another provider`,
        "not-sent",
        { reason: "provider-mismatch" },
      );
    }

    let credential: string;
    try {
      credential = await this.secretResolver.resolve(request.action.secretRef);
    } catch {
      return failedResult(
        `${providerLabel} workflow credential could not be resolved`,
        "not-sent",
        { reason: "credential-unavailable" },
      );
    }
    if (typeof credential !== "string" || credential.trim().length === 0) {
      return failedResult(
        `${providerLabel} workflow credential could not be resolved`,
        "not-sent",
        { reason: "credential-unavailable" },
      );
    }

    const inputs = resolveWorkflowInputs(request);
    if (inputs === undefined) {
      return failedResult(
        `${providerLabel} workflow inputs exceeded the execution bound`,
        "not-sent",
        { reason: "inputs-too-large" },
      );
    }

    const providerRequest: WorkflowDispatchRequest = {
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
          `${providerLabel} workflow dispatch was confirmed during reconciliation`,
          recovered.externalId ?? request.previousOutcome?.externalId,
          { reconciled: true },
        );
      }
      if (recovered.status === "unknown") {
        return recoveredResult(
          `${providerLabel} workflow dispatch remains uncertain`,
          request.previousOutcome?.externalId,
        );
      }
    }

    const workflowCheck = await this.checkWorkflow(providerRequest);
    if (workflowCheck === "not-found") {
      return failedResult(
        `Configured ${providerLabel} workflow was not found`,
        "not-sent",
        { reason: "workflow-not-found" },
      );
    }
    if (workflowCheck === "unknown") {
      return failedResult(
        `${providerLabel} workflow could not be confirmed`,
        "not-sent",
        { reason: "workflow-check-failed" },
      );
    }

    return this.dispatch(providerRequest);
  }

  private async checkWorkflow(
    request: WorkflowDispatchRequest,
  ): Promise<"found" | "not-found" | "unknown"> {
    const lookupRequest = {
      repository: request.repository,
      workflow: request.workflow,
      ref: request.ref,
      credential: request.credential,
    };
    try {
      const response = parseWorkflowLookupResponse(
        await this.provider.getWorkflow(lookupRequest),
      );
      return response.exists ? "found" : "not-found";
    } catch (error) {
      const classified = classifyWorkflowProviderError(error);
      return classified.externalEffect === "not-sent" &&
        (classified.kind === "not-found" ||
          classified.kind === "workflow-not-found")
        ? "not-found"
        : "unknown";
    }
  }

  private async dispatch(
    request: WorkflowDispatchRequest,
  ): Promise<ActionExecutionResult> {
    const providerLabel = workflowProviderLabel(this.providerName);
    let response: WorkflowDispatchResponse;
    try {
      response = parseWorkflowDispatchResponse(
        await this.provider.dispatch(request),
      );
    } catch (error) {
      const classified = classifyWorkflowProviderError(error);
      if (classified.externalEffect === "not-sent") {
        return failedResult(
          `${providerLabel} workflow dispatch was not sent`,
          "not-sent",
          { reason: classified.kind },
        );
      }
      return this.reconcileUncertain(request, undefined);
    }

    if (response.effect === "sent") {
      return succeededResult(
        `${providerLabel} workflow dispatch was accepted`,
        response.externalId,
        { dispatched: true },
      );
    }
    if (response.effect === "not-sent") {
      return failedResult(
        `${providerLabel} workflow dispatch was not sent`,
        "not-sent",
        { reason: "provider-rejected" },
      );
    }
    return this.reconcileUncertain(request, response.externalId);
  }

  private async reconcileUncertain(
    request: WorkflowDispatchRequest,
    externalId: string | undefined,
  ): Promise<ActionExecutionResult> {
    const providerLabel = workflowProviderLabel(this.providerName);
    const response = await this.reconcile(request, externalId);
    if (response.status === "found") {
      return succeededResult(
        `${providerLabel} workflow dispatch was confirmed during reconciliation`,
        response.externalId ?? externalId,
        { reconciled: true },
      );
    }
    if (response.status === "not-found") {
      return failedResult(
        `${providerLabel} workflow dispatch was not found after an uncertain request`,
        "not-sent",
        { reconciled: "not-found" },
        externalId,
      );
    }
    return recoveredResult(
      `${providerLabel} workflow dispatch outcome is uncertain`,
      response.externalId ?? externalId,
    );
  }

  private async reconcile(
    request: WorkflowDispatchRequest,
    externalId: string | undefined,
  ): Promise<WorkflowReconciliationResponse> {
    const reconciliationRequest: WorkflowReconciliationRequest = {
      ...request,
      externalId,
    };
    try {
      return parseWorkflowReconciliationResponse(
        await this.provider.reconcile(reconciliationRequest),
      );
    } catch {
      return { status: "unknown", externalId: undefined };
    }
  }
}

/**
 * Executes GitHub workflow-dispatch actions through the provider-neutral workflow executor.
 */
export class GitHubWorkflowDispatchExecutor extends WorkflowDispatchExecutor {
  /**
   * Create a GitHub workflow-dispatch executor.
   *
   * @param provider Injected GitHub workflow mutation and reconciliation boundary.
   * @param secretResolver Execution-time named-secret resolver.
   */
  constructor(provider: WorkflowProvider, secretResolver: SecretResolver) {
    super(provider, secretResolver, "github");
  }
}

/**
 * Executes Forgejo workflow-dispatch actions through the provider-neutral workflow executor.
 */
export class ForgejoWorkflowDispatchExecutor extends WorkflowDispatchExecutor {
  /**
   * Create a Forgejo workflow-dispatch executor.
   *
   * @param provider Injected Forgejo workflow mutation and reconciliation boundary.
   * @param secretResolver Execution-time named-secret resolver.
   */
  constructor(provider: WorkflowProvider, secretResolver: SecretResolver) {
    super(provider, secretResolver, "forgejo");
  }
}

/**
 * Default action registry used when an application does not receive a custom executor.
 */
export class DefaultActionExecutor implements ActionExecutor {
  private readonly recording = new RecordingActionExecutor();
  private readonly workflows = new Map<
    WorkflowProviderName,
    WorkflowDispatchExecutor
  >();
  private readonly reconciliation: HostReconciliationExecutor | undefined;

  /**
   * Create the default executor registry.
   *
   * The first provider and resolver pair is the GitHub slot. The second pair is independently
   * scoped to Forgejo and is registered only when both Forgejo dependencies are supplied.
   *
   * @param githubProvider GitHub workflow provider, or undefined when unavailable.
   * @param githubSecretResolver GitHub or compatibility runtime secret resolver.
   * @param forgejoProvider Forgejo workflow provider, or undefined when unavailable.
   * @param forgejoSecretResolver Forgejo runtime secret resolver, or undefined when unavailable.
   * @param hostReconciliationOptions Host-reconciliation dependencies, or undefined when unavailable.
   */
  constructor(
    githubProvider: WorkflowProvider | undefined,
    githubSecretResolver: SecretResolver | undefined,
    forgejoProvider: WorkflowProvider | undefined = undefined,
    forgejoSecretResolver: SecretResolver | undefined = undefined,
    hostReconciliationOptions:
      | HostReconciliationExecutorOptions
      | undefined = undefined,
  ) {
    if (githubProvider !== undefined && githubSecretResolver !== undefined) {
      this.workflows.set(
        "github",
        new GitHubWorkflowDispatchExecutor(
          githubProvider,
          githubSecretResolver,
        ),
      );
    }
    if (forgejoProvider !== undefined && forgejoSecretResolver !== undefined) {
      this.workflows.set(
        "forgejo",
        new ForgejoWorkflowDispatchExecutor(
          forgejoProvider,
          forgejoSecretResolver,
        ),
      );
    }
    this.reconciliation =
      hostReconciliationOptions === undefined
        ? undefined
        : new HostReconciliationExecutor(hostReconciliationOptions);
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
    if (request.action.kind === "host-reconciliation") {
      return this.reconciliation === undefined
        ? Promise.resolve(
            failedResult(
              "Host reconciliation dependencies are not configured",
              "not-sent",
              { reason: "host-reconciliation-unavailable" },
            ),
          )
        : this.reconciliation.execute(request);
    }
    const workflow = this.workflows.get(request.action.provider);
    if (workflow === undefined) {
      return Promise.resolve(
        failedResult(
          `${workflowProviderLabel(request.action.provider)} workflow provider is not configured`,
          "not-sent",
          { reason: "provider-unavailable" },
        ),
      );
    }
    return workflow.execute(request);
  }
}

function workflowProviderLabel(provider: WorkflowProviderName): string {
  return provider === "forgejo" ? "Forgejo" : "GitHub";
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
