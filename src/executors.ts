import type {
  ActionExecutionRequest,
  ActionExecutionResult,
  ActionExecutor,
  RecordingInvocation,
} from "./types.ts";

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
    };
  }
}
