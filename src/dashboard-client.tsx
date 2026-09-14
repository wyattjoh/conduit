import { StrictMode, useEffect, useState } from "react";
import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { DashboardSnapshot, DashboardState } from "./dashboard.ts";

type DashboardLoadState =
  | { readonly state: "loading" }
  | { readonly state: "failed"; readonly message: string }
  | { readonly state: "ready"; readonly dashboard: DashboardSnapshot };

/**
 * Render the data-loading shell for the browser dashboard.
 *
 * Server rendering intentionally remains in the loading state because data access occurs only in
 * the browser through the read-only dashboard API.
 *
 * @returns The loading, failed, or ready dashboard view.
 */
export function DashboardApp(): ReactElement {
  const [loadState, setLoadState] = useState<DashboardLoadState>({
    state: "loading",
  });

  useEffect(() => {
    let active = true;
    fetch("/api/dashboard", {
      headers: { accept: "application/json" },
    })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error("Dashboard data is unavailable.");
        }
        return (await response.json()) as DashboardSnapshot;
      })
      .then((dashboard) => {
        if (active) {
          setLoadState({ state: "ready", dashboard });
        }
      })
      .catch(() => {
        if (active) {
          setLoadState({
            state: "failed",
            message: "Dashboard data is unavailable. Check the local service.",
          });
        }
      });

    return () => {
      active = false;
    };
  }, []);

  if (loadState.state === "loading") {
    return (
      <section className="dashboard-loading" aria-live="polite">
        Loading Conduit dashboard…
      </section>
    );
  }

  if (loadState.state === "failed") {
    return (
      <section className="dashboard-error" role="alert">
        {loadState.message}
      </section>
    );
  }

  return <DashboardContent dashboard={loadState.dashboard} />;
}

/**
 * Render the ready dashboard view from a safe API projection.
 *
 * @param dashboard Read-only configuration and ledger projection.
 * @returns The dashboard's operator-facing sections.
 */
export function DashboardContent({
  dashboard,
}: {
  readonly dashboard: DashboardSnapshot;
}): ReactElement {
  return (
    <>
      <header className="dashboard-header">
        <div>
          <p className="dashboard-kicker">Tailnet · read-only operations</p>
          <h1>Conduit dashboard</h1>
          <p className="dashboard-subtitle">
            Trace trusted observations from source health through routed actions
            without exposing credentials or granting browser mutation authority.
          </p>
        </div>
        <span
          className={`dashboard-status dashboard-status--${dashboard.state}`}
        >
          {dashboard.state}
        </span>
      </header>

      <section className="dashboard-grid" aria-label="Current queue summary">
        <SummaryCard
          label="Sources"
          value={dashboard.sources.length}
          detail={stateDetail(
            dashboard.sources.map((source) => source.health.state),
          )}
        />
        <SummaryCard
          label="Canonical events"
          value={dashboard.events.length}
          detail={collectionDetail(dashboard.events.length)}
        />
        <SummaryCard
          label="Queue depth"
          value={dashboard.queue.depth}
          detail={`${dashboard.queue.queued} queued · ${dashboard.queue.running} running`}
        />
        <SummaryCard
          label="Blocked"
          value={dashboard.queue.blocked}
          detail={
            dashboard.queue.nextRetryAt === null
              ? "No scheduled retry"
              : `Next retry ${dashboard.queue.nextRetryAt}`
          }
        />
      </section>

      <SourceSection dashboard={dashboard} />
      <RelaySection dashboard={dashboard} />
      <EventSection dashboard={dashboard} />
      <ActionSection dashboard={dashboard} />
      <ConfigurationSection dashboard={dashboard} />
      <p className="dashboard-muted">
        Generated {dashboard.generatedAt}. Correlation identifiers are retained
        from the durable ledger; this view has no dispatch, retry, approval, or
        configuration-edit controls.
      </p>
    </>
  );
}

function SummaryCard({
  label,
  value,
  detail,
}: {
  readonly label: string;
  readonly value: number;
  readonly detail: string;
}): ReactElement {
  return (
    <article className="dashboard-card">
      <p className="dashboard-card-label">{label}</p>
      <p className="dashboard-card-value">{value}</p>
      <p className="dashboard-card-detail">{detail}</p>
    </article>
  );
}

function SourceSection({
  dashboard,
}: {
  readonly dashboard: DashboardSnapshot;
}): ReactElement {
  return (
    <section className="dashboard-section">
      <h2>Source health and cursors</h2>
      {dashboard.sources.length === 0 ? (
        <EmptyState text="No sources are configured." />
      ) : (
        <div className="dashboard-table-wrap">
          <table className="dashboard-table">
            <thead>
              <tr>
                <th>Source</th>
                <th>Observation</th>
                <th>Health</th>
                <th>Last observed</th>
                <th>Cursor</th>
              </tr>
            </thead>
            <tbody>
              {dashboard.sources.map((source) => (
                <tr key={source.id}>
                  <td>
                    <strong>{source.id}</strong>
                    <br />
                    <span className="dashboard-muted">
                      {source.provider} · {source.repository}@{source.ref}
                    </span>
                    <br />
                    <span className="dashboard-muted">
                      Secret: {source.secretRef ?? "None"}
                    </span>
                  </td>
                  <td>
                    {source.observationModes.join(", ")}
                    <br />
                    <span className="dashboard-muted">
                      {source.pollIntervalMs === null
                        ? "No polling schedule"
                        : `Every ${source.pollIntervalMs} ms`}
                    </span>
                  </td>
                  <td>
                    <StatusPill state={source.health.state} />
                    {source.health.error === null ? null : (
                      <p className="dashboard-muted">
                        {source.health.error.message}
                      </p>
                    )}
                  </td>
                  <td>{source.health.lastObservedAt ?? "Never"}</td>
                  <td>
                    {source.cursor === null ? (
                      "None"
                    ) : (
                      <span className="dashboard-code">
                        {source.cursor.headSha ?? "No head"} · conditional
                        values {cursorFlags(source.cursor)}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function RelaySection({
  dashboard,
}: {
  readonly dashboard: DashboardSnapshot;
}): ReactElement {
  const relay = dashboard.relay;
  return (
    <section className="dashboard-section">
      <h2>Relay</h2>
      <div className="dashboard-detail-grid">
        <dl>
          <dt>State</dt>
          <dd>
            <StatusPill state={relay.state} />
          </dd>
          <dt>Pending receipts</dt>
          <dd>{relay.pending === null ? "Unknown" : relay.pending}</dd>
        </dl>
        <dl>
          <dt>Lag</dt>
          <dd>{relay.lagMs === null ? "Unknown" : `${relay.lagMs} ms`}</dd>
          <dt>Last received</dt>
          <dd>{relay.lastReceivedAt ?? "Never"}</dd>
        </dl>
      </div>
    </section>
  );
}

function EventSection({
  dashboard,
}: {
  readonly dashboard: DashboardSnapshot;
}): ReactElement {
  return (
    <section className="dashboard-section">
      <h2>Recent canonical events and route fan-out</h2>
      {dashboard.events.length === 0 ? (
        <EmptyState text="No canonical green events have been recorded." />
      ) : (
        <div className="dashboard-table-wrap">
          <table className="dashboard-table">
            <thead>
              <tr>
                <th>Event</th>
                <th>First receipt</th>
                <th>Routes</th>
                <th>Actions</th>
                <th>Receipts</th>
              </tr>
            </thead>
            <tbody>
              {dashboard.events.map((event) => (
                <tr key={event.eventKey}>
                  <td>
                    <span className="dashboard-code">{event.eventKey}</span>
                    <br />
                    <span className="dashboard-muted">
                      {event.repository}@{event.ref} · {event.sha}
                    </span>
                  </td>
                  <td className="dashboard-code">{event.firstReceiptId}</td>
                  <td>{listOrNone(event.routeIds)}</td>
                  <td>{listOrNone(event.actionIds)}</td>
                  <td>{event.receiptCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ActionSection({
  dashboard,
}: {
  readonly dashboard: DashboardSnapshot;
}): ReactElement {
  return (
    <section className="dashboard-section">
      <h2>Action attempts and outcomes</h2>
      {dashboard.actions.length === 0 ? (
        <EmptyState text="No routed action plans exist yet." />
      ) : (
        <div className="dashboard-table-wrap">
          <table className="dashboard-table">
            <thead>
              <tr>
                <th>Action</th>
                <th>Status</th>
                <th>Correlation</th>
                <th>Attempts</th>
                <th>Outcome / blocker</th>
              </tr>
            </thead>
            <tbody>
              {dashboard.actions.map((action) => (
                <tr key={action.planId}>
                  <td>
                    <strong>{action.actionId}</strong>
                    <br />
                    <span className="dashboard-code">{action.planId}</span>
                  </td>
                  <td>
                    <StatusPill state={action.status} />
                  </td>
                  <td>
                    <span className="dashboard-code">
                      event {action.correlation.eventKey}
                      <br />
                      receipt {action.correlation.receiptId ?? "pending"}
                      <br />
                      routes {listOrNone(action.correlation.routeIds)}
                    </span>
                  </td>
                  <td>
                    {action.attemptHistory.length === 0 ? (
                      "None"
                    ) : (
                      <span>
                        {action.attemptHistory
                          .map(
                            (attempt) =>
                              `${attempt.attemptNumber}:${attempt.status}`,
                          )
                          .join(" · ")}
                      </span>
                    )}
                  </td>
                  <td>
                    {action.blocker === null ? (
                      action.outcome === null ? (
                        "No terminal outcome"
                      ) : (
                        action.outcome.summary
                      )
                    ) : (
                      <span className="dashboard-error">
                        {action.blocker.reason}
                      </span>
                    )}
                    {action.externalRunId === null ? null : (
                      <p className="dashboard-muted">
                        External run: {action.externalRunId}
                      </p>
                    )}
                    <p className="dashboard-muted">
                      Retry: {action.retry.state}
                    </p>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ConfigurationSection({
  dashboard,
}: {
  readonly dashboard: DashboardSnapshot;
}): ReactElement {
  const config = dashboard.config;
  return (
    <section className="dashboard-section">
      <h2>Effective configuration</h2>
      <div className="dashboard-detail-grid">
        <dl>
          <dt>Revision</dt>
          <dd className="dashboard-code">{config.revision}</dd>
          <dt>Named secret references</dt>
          <dd>{listOrNone(config.secrets.map((secret) => secret.name))}</dd>
          <dt>Schedules</dt>
          <dd>
            {config.schedules.length === 0
              ? "None"
              : config.schedules
                  .map(
                    (schedule) =>
                      `${schedule.sourceId} every ${schedule.intervalMs} ms`,
                  )
                  .join(" · ")}
          </dd>
        </dl>
        <dl>
          <dt>Sources</dt>
          <dd>{config.sources.length}</dd>
          <dt>Routes</dt>
          <dd>{config.routes.length}</dd>
          <dt>Actions</dt>
          <dd>{config.actions.length}</dd>
          <dt>Targets / templates</dt>
          <dd>
            {config.targets.length} / {config.templates.length}
          </dd>
        </dl>
      </div>

      <h3>Routes</h3>
      {config.routes.length === 0 ? (
        <EmptyState text="No routes are configured." />
      ) : (
        <div className="dashboard-table-wrap">
          <table className="dashboard-table">
            <thead>
              <tr>
                <th>Route</th>
                <th>Source</th>
                <th>Predicate</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {config.routes.map((route) => (
                <tr key={route.id}>
                  <td className="dashboard-code">{route.id}</td>
                  <td>{route.sourceId}</td>
                  <td className="dashboard-code">
                    {predicateDetail(route.predicate)}
                  </td>
                  <td>{listOrNone(route.actionIds)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3>Actions</h3>
      {config.actions.length === 0 ? (
        <EmptyState text="No actions are configured." />
      ) : (
        <div className="dashboard-table-wrap">
          <table className="dashboard-table">
            <thead>
              <tr>
                <th>Action</th>
                <th>Kind / target</th>
                <th>Secret reference</th>
                <th>Max outcome bytes</th>
                <th>Inputs</th>
              </tr>
            </thead>
            <tbody>
              {config.actions.map((action) => (
                <tr key={action.id}>
                  <td>
                    <strong>{action.id}</strong>
                    <br />
                    <span className="dashboard-muted">{action.label}</span>
                  </td>
                  <td>
                    <span className="dashboard-code">{action.kind}</span>
                    <br />
                    <span className="dashboard-muted">
                      {actionTargetDetail(action)}
                    </span>
                  </td>
                  <td>{action.secretRef ?? "None"}</td>
                  <td>{action.maxOutcomeBytes}</td>
                  <td className="dashboard-code">
                    {action.kind === "workflow-dispatch"
                      ? JSON.stringify(action.inputs)
                      : "None"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3>Targets and templates</h3>
      {config.targets.length === 0 && config.templates.length === 0 ? (
        <EmptyState text="No host targets or agent templates are configured." />
      ) : (
        <div className="dashboard-detail-grid">
          <dl>
            <dt>Targets</dt>
            <dd>{config.targets.length}</dd>
          </dl>
          <dl>
            <dt>Templates</dt>
            <dd>{config.templates.length}</dd>
          </dl>
        </div>
      )}
    </section>
  );
}

function predicateDetail(
  predicate: DashboardSnapshot["config"]["routes"][number]["predicate"],
): string {
  const values = Object.entries(predicate)
    .filter(([, value]) => value !== null)
    .map(([key, value]) => `${key}=${value}`);
  return values.join(" · ") || "any event";
}

function actionTargetDetail(
  action: DashboardSnapshot["config"]["actions"][number],
): string {
  if (action.kind === "record") {
    return action.label;
  }
  if (action.kind === "host-reconciliation") {
    return `target=${action.targetId}`;
  }
  return `${action.provider}:${action.repository}@${action.ref} · ${action.workflow}`;
}

function EmptyState({ text }: { readonly text: string }): ReactElement {
  return <p className="dashboard-empty">{text}</p>;
}

function StatusPill({ state }: { readonly state: string }): ReactElement {
  const safeState = state as DashboardState;
  return (
    <span className={`dashboard-pill dashboard-pill--${safeState}`}>
      {state}
    </span>
  );
}

function stateDetail(states: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const state of states) {
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return (
    [...counts.entries()]
      .map(([state, count]) => `${count} ${state}`)
      .join(" · ") || "None configured"
  );
}

function collectionDetail(count: number): string {
  return count === 0 ? "Empty" : `${count} retained in this view`;
}

function cursorFlags(
  cursor: DashboardSnapshot["sourceCursors"][number],
): string {
  return (
    [
      cursor.hasProviderCursor ? "provider" : undefined,
      cursor.hasEtag ? "etag" : undefined,
      cursor.hasLastModified ? "modified" : undefined,
    ]
      .filter((flag): flag is string => flag !== undefined)
      .join(", ") || "none"
  );
}

function listOrNone(values: readonly string[]): string {
  return values.length === 0 ? "None" : values.join(", ");
}

const root =
  typeof document === "undefined" ? null : document.getElementById("root");
if (root !== null) {
  createRoot(root).render(
    <StrictMode>
      <DashboardApp />
    </StrictMode>,
  );
}
