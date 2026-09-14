/**
 * Inline styles used by the read-only Conduit dashboard shell and React client.
 */
export const DASHBOARD_STYLES = `
:root {
  color-scheme: dark;
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: #0f172a;
  color: #e2e8f0;
  font-synthesis: none;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-width: 320px;
  background: #0f172a;
}

button,
input,
select,
textarea {
  font: inherit;
}

.dashboard-shell {
  width: min(1440px, 100%);
  margin: 0 auto;
  padding: 2rem clamp(1rem, 4vw, 4rem) 4rem;
}

.dashboard-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 2rem;
}

.dashboard-kicker {
  margin: 0 0 0.35rem;
  color: #94a3b8;
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.dashboard-header h1,
.dashboard-section h2,
.dashboard-section h3,
.dashboard-section p {
  margin-top: 0;
}

.dashboard-header h1 {
  margin-bottom: 0.5rem;
  color: #f8fafc;
  font-size: clamp(1.8rem, 4vw, 3rem);
  line-height: 1.05;
}

.dashboard-subtitle,
.dashboard-muted {
  color: #94a3b8;
}

.dashboard-subtitle {
  max-width: 62ch;
  margin-bottom: 0;
  line-height: 1.6;
}

.dashboard-status {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  border: 1px solid #334155;
  border-radius: 999px;
  padding: 0.5rem 0.75rem;
  color: #cbd5e1;
  font-size: 0.8rem;
  font-weight: 700;
  text-transform: capitalize;
}

.dashboard-status::before {
  width: 0.55rem;
  height: 0.55rem;
  border-radius: 50%;
  background: #64748b;
  content: "";
}

.dashboard-status--healthy::before {
  background: #34d399;
}

.dashboard-status--stale::before,
.dashboard-status--partial::before {
  background: #fbbf24;
}

.dashboard-status--failed::before,
.dashboard-status--blocked::before {
  background: #fb7185;
}

.dashboard-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 1rem;
  margin-bottom: 2rem;
}

.dashboard-card,
.dashboard-section {
  border: 1px solid #1e293b;
  border-radius: 1rem;
  background: #111c31;
  box-shadow: 0 1rem 3rem rgb(2 6 23 / 18%);
}

.dashboard-card {
  padding: 1.25rem;
}

.dashboard-card-label {
  margin-bottom: 0.65rem;
  color: #94a3b8;
  font-size: 0.78rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.dashboard-card-value {
  margin: 0;
  color: #f8fafc;
  font-size: 2rem;
  font-weight: 700;
}

.dashboard-card-detail {
  margin: 0.4rem 0 0;
  color: #64748b;
  font-size: 0.82rem;
}

.dashboard-section {
  margin-bottom: 1rem;
  padding: 1.25rem;
}

.dashboard-section h2 {
  margin-bottom: 1rem;
  color: #f8fafc;
  font-size: 1.15rem;
}

.dashboard-table-wrap {
  overflow-x: auto;
}

.dashboard-table {
  width: 100%;
  border-collapse: collapse;
  min-width: 680px;
}

.dashboard-table th,
.dashboard-table td {
  border-bottom: 1px solid #1e293b;
  padding: 0.8rem 0.65rem;
  text-align: left;
  vertical-align: top;
}

.dashboard-table th {
  color: #94a3b8;
  font-size: 0.72rem;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.dashboard-table td {
  color: #cbd5e1;
  font-size: 0.88rem;
}

.dashboard-table tr:last-child td {
  border-bottom: 0;
}

.dashboard-code {
  color: #a5b4fc;
  font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
  font-size: 0.78rem;
  overflow-wrap: anywhere;
}

.dashboard-pill {
  display: inline-flex;
  border-radius: 999px;
  padding: 0.2rem 0.55rem;
  background: #1e293b;
  color: #cbd5e1;
  font-size: 0.72rem;
  font-weight: 700;
  text-transform: capitalize;
}

.dashboard-pill--healthy,
.dashboard-pill--succeeded {
  background: rgb(16 185 129 / 14%);
  color: #6ee7b7;
}

.dashboard-pill--stale,
.dashboard-pill--partial,
.dashboard-pill--queued,
.dashboard-pill--running {
  background: rgb(245 158 11 / 14%);
  color: #fcd34d;
}

.dashboard-pill--failed,
.dashboard-pill--blocked {
  background: rgb(244 63 94 / 14%);
  color: #fda4af;
}

.dashboard-empty,
.dashboard-error,
.dashboard-loading {
  border: 1px dashed #334155;
  border-radius: 0.75rem;
  padding: 1rem;
  color: #94a3b8;
  line-height: 1.5;
}

.dashboard-error {
  border-color: rgb(244 63 94 / 35%);
  color: #fda4af;
}

.dashboard-detail-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1rem;
}

.dashboard-detail-grid dl {
  margin: 0;
}

.dashboard-detail-grid dt {
  margin-bottom: 0.25rem;
  color: #64748b;
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.dashboard-detail-grid dd {
  margin: 0 0 0.9rem;
  color: #cbd5e1;
  overflow-wrap: anywhere;
}

@media (max-width: 900px) {
  .dashboard-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .dashboard-header {
    flex-direction: column;
  }
}

@media (max-width: 560px) {
  .dashboard-shell {
    padding-top: 1.25rem;
  }

  .dashboard-grid,
  .dashboard-detail-grid {
    grid-template-columns: 1fr;
  }
}
`;
