export const RELEASE_ORCHESTRATOR_CSS = `
.dsh-ro-shell {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 20px;
  max-width: 1180px;
  margin: 0 auto;
  color: var(--dsw-text-primary, inherit);
}
.dsh-ro-card {
  border: 1px solid var(--dsw-border-subtle, rgba(128, 128, 128, 0.24));
  border-radius: 12px;
  padding: 14px 16px;
  background: var(--dsw-surface-elevated, rgba(148, 163, 184, 0.05));
}
.dsh-ro-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
}
.dsh-ro-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
}
.dsh-ro-subtitle {
  margin: 4px 0 0;
  font-size: 12px;
  opacity: 0.78;
}
.dsh-ro-row {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  align-items: center;
}
.dsh-ro-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 10px;
}
.dsh-ro-stage-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 8px;
}
.dsh-ro-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid rgba(128, 128, 128, 0.32);
}
.dsh-ro-pill.is-ok {
  color: #15803d;
  border-color: rgba(22, 163, 74, 0.45);
  background: rgba(22, 163, 74, 0.1);
}
.dsh-ro-pill.is-warn {
  color: #b45309;
  border-color: rgba(217, 119, 6, 0.45);
  background: rgba(217, 119, 6, 0.1);
}
.dsh-ro-pill.is-err {
  color: #b91c1c;
  border-color: rgba(220, 38, 38, 0.45);
  background: rgba(220, 38, 38, 0.1);
}
.dsh-ro-pill.is-run {
  color: #1d4ed8;
  border-color: rgba(37, 99, 235, 0.45);
  background: rgba(37, 99, 235, 0.1);
}
.dsh-ro-btn {
  border: 1px solid var(--dsw-border-subtle, rgba(128, 128, 128, 0.35));
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  background: transparent;
  color: inherit;
}
.dsh-ro-btn.is-primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #fff;
}
.dsh-ro-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.dsh-ro-input, .dsh-ro-select {
  border: 1px solid var(--dsw-border-subtle, rgba(128, 128, 128, 0.35));
  border-radius: 8px;
  padding: 6px 9px;
  font-size: 12px;
  background: transparent;
  color: inherit;
}
.dsh-ro-logs {
  max-height: 280px;
  overflow-y: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  line-height: 1.5;
  padding: 10px;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.06);
  border: 1px solid rgba(128, 128, 128, 0.2);
}
.dsh-ro-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
`
