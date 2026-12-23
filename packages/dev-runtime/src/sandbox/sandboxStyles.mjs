// Self-contained light & dark theme styles for the offline palette sandbox shell.
export const SANDBOX_STYLES = `
:root, :root[data-theme="light"] {
  color-scheme: light;
  --sb-bg: #f4f6f9;
  --sb-surface: #ffffff;
  --sb-surface-alt: #f8fafc;
  --sb-border: #dce2ec;
  --sb-border-strong: #c5cedd;
  --sb-text: #0f172a;
  --sb-text-muted: #475569;
  --sb-accent: #2563eb;
  --sb-accent-soft: #e8f0fe;
  --sb-accent-text: #1d4ed8;
  --sb-danger: #dc2626;
  --sb-danger-bg: #fef2f2;
  --sb-danger-border: #fecaca;
  --sb-ok: #15803d;
  --sb-ok-bg: #dcfce7;
  --sb-shadow: 0 8px 28px rgba(15, 23, 42, 0.08);
  --sb-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sb-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --sb-bg: #0b0f17;
  --sb-surface: #111827;
  --sb-surface-alt: #182132;
  --sb-border: #253044;
  --sb-border-strong: #374762;
  --sb-text: #f1f5f9;
  --sb-text-muted: #94a3b8;
  --sb-accent: #3b82f6;
  --sb-accent-soft: rgba(59, 130, 246, 0.18);
  --sb-accent-text: #93c5fd;
  --sb-danger: #f87171;
  --sb-danger-bg: rgba(127, 29, 29, 0.35);
  --sb-danger-border: rgba(248, 113, 113, 0.45);
  --sb-ok: #4ade80;
  --sb-ok-bg: rgba(21, 128, 61, 0.25);
  --sb-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
}
* { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0; height: 100%; overflow: hidden;
  background: var(--sb-bg); color: var(--sb-text);
  font-family: var(--sb-sans); font-size: 13px; line-height: 1.45;
}
.sb-shell {
  display: grid;
  grid-template-columns: 264px 1fr 340px;
  grid-template-rows: 52px 1fr;
  height: 100vh; width: 100vw;
}
.sb-header {
  grid-column: 1 / -1;
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 0 16px;
  background: var(--sb-surface);
  border-bottom: 1px solid var(--sb-border);
}
.sb-brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
.sb-logo {
  width: 24px; height: 24px; border-radius: 6px;
  background: var(--sb-accent); color: #ffffff;
  display: grid; place-items: center; font-weight: 700; font-size: 13px; flex-shrink: 0;
}
.sb-brand h1 {
  margin: 0; font-size: 14px; font-weight: 600;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sb-badge {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 7px; border-radius: 999px;
  font-size: 11px; font-weight: 500; font-family: var(--sb-mono);
  background: var(--sb-surface-alt); color: var(--sb-text-muted);
  border: 1px solid var(--sb-border); white-space: nowrap;
}
.sb-badge--accent { background: var(--sb-accent-soft); color: var(--sb-accent-text); border-color: transparent; }
.sb-controls { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.sb-segmented {
  display: inline-flex; border: 1px solid var(--sb-border);
  border-radius: 7px; overflow: hidden; background: var(--sb-surface-alt);
}
.sb-segmented button {
  border: 0; background: transparent; color: var(--sb-text-muted);
  padding: 5px 10px; font-size: 12px; font-weight: 500; cursor: pointer;
}
.sb-segmented button[aria-pressed="true"] {
  background: var(--sb-accent); color: #ffffff;
}
.sb-btn {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 5px 10px; border-radius: 7px;
  border: 1px solid var(--sb-border); background: var(--sb-surface);
  color: var(--sb-text); font-size: 12px; font-weight: 500; cursor: pointer;
}
.sb-btn:hover { background: var(--sb-surface-alt); border-color: var(--sb-border-strong); }
.sb-link-hint {
  display: inline-flex; align-items: center; gap: 8px;
  padding: 4px 10px; border-radius: 7px;
  background: var(--sb-surface-alt); border: 1px solid var(--sb-border);
  color: var(--sb-text-muted); font-size: 12px; white-space: nowrap;
}
.sb-link-hint code {
  font-family: var(--sb-mono); font-size: 11px; color: var(--sb-text);
  background: var(--sb-surface); padding: 1px 5px; border-radius: 4px;
  border: 1px solid var(--sb-border);
}
.sb-link-hint a { color: var(--sb-accent-text); text-decoration: none; font-weight: 500; }
.sb-link-hint a:hover { text-decoration: underline; }

.sb-sidebar {
  display: flex; flex-direction: column; min-height: 0;
  background: var(--sb-surface); border-right: 1px solid var(--sb-border);
}
.sb-sidebar-top { padding: 10px 12px; border-bottom: 1px solid var(--sb-border); }
.sb-search {
  width: 100%; padding: 6px 9px; border-radius: 7px;
  border: 1px solid var(--sb-border); background: var(--sb-bg);
  color: var(--sb-text); font-size: 12px;
}
.sb-tile-list { flex: 1; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 4px; }
.sb-tile-group { display: flex; flex-direction: column; gap: 2px; }
.sb-tile-btn {
  width: 100%; text-align: left; display: flex; flex-direction: column; gap: 4px;
  padding: 8px 10px; border-radius: 8px; border: 1px solid transparent;
  background: transparent; color: var(--sb-text); cursor: pointer;
}
.sb-tile-btn:hover { background: var(--sb-surface-alt); }
.sb-tile-btn[aria-current="true"] { background: var(--sb-accent-soft); border-color: var(--sb-accent); }
.sb-tile-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.sb-tile-name { font-weight: 600; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sb-facets { display: flex; flex-wrap: wrap; gap: 4px; }
.sb-facet-chip {
  font-family: var(--sb-mono); font-size: 10px; padding: 1px 5px; border-radius: 4px;
  background: var(--sb-surface-alt); color: var(--sb-text-muted); border: 1px solid var(--sb-border);
}
.sb-variant-list { display: flex; flex-direction: column; gap: 2px; padding: 2px 0 4px 14px; }
.sb-variant-btn {
  width: 100%; text-align: left; padding: 5px 8px; border-radius: 6px;
  border: 1px solid transparent; background: transparent;
  color: var(--sb-text-muted); font-size: 12px; cursor: pointer;
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
}
.sb-variant-btn:hover { background: var(--sb-surface-alt); color: var(--sb-text); }
.sb-variant-btn[aria-current="true"] {
  background: var(--sb-accent-soft); color: var(--sb-accent-text);
  border-color: var(--sb-accent); font-weight: 600;
}

.sb-center {
  display: flex; flex-direction: column; min-width: 0; min-height: 0;
  background: var(--sb-bg); position: relative;
}
.sb-stage-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 8px 14px; background: var(--sb-surface); border-bottom: 1px solid var(--sb-border);
}
.sb-stage-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
.sb-stage-ref { font-family: var(--sb-mono); font-size: 11px; color: var(--sb-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sb-stage-viewport {
  flex: 1; overflow: auto; padding: 18px;
  display: flex; justify-content: center; align-items: stretch;
}
.sb-stage-frame-wrap {
  width: 100%; height: 100%; min-height: 360px;
  background: var(--sb-surface); border: 1px solid var(--sb-border);
  border-radius: 10px; overflow: hidden; box-shadow: var(--sb-shadow);
}
.sb-stage-frame-wrap[data-viewport="mobile"] { width: 390px; max-width: 100%; }
.sb-stage-frame { width: 100%; height: 100%; border: 0; display: block; background: transparent; }

.sb-inspector {
  display: flex; flex-direction: column; min-height: 0;
  background: var(--sb-surface); border-left: 1px solid var(--sb-border);
}
.sb-inspector-header {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 10px 14px; border-bottom: 1px solid var(--sb-border);
}
.sb-inspector-header h2 { margin: 0; font-size: 13px; font-weight: 600; }
.sb-inspector-body {
  flex: 1; overflow-y: auto; padding: 14px;
  display: flex; flex-direction: column; gap: 12px;
}
.sb-inspector-body input[type="text"],
.sb-inspector-body input[type="number"],
.sb-inspector-body textarea {
  width: 100%; padding: 6px 9px; border-radius: 6px;
  border: 1px solid var(--sb-border); background: var(--sb-bg);
  color: var(--sb-text); font: inherit; font-size: 12px;
}
.sb-inspector-body textarea { font-family: var(--sb-mono); min-height: 76px; resize: vertical; }
.sb-field { display: flex; flex-direction: column; gap: 4px; }
.sb-field-label { display: flex; justify-content: space-between; gap: 6px; font-size: 12px; font-weight: 600; }
.sb-field-type { font-family: var(--sb-mono); font-size: 10px; color: var(--sb-text-muted); font-weight: 400; }
.sb-field-desc { font-size: 11px; color: var(--sb-text-muted); }
.sb-field-error { font-size: 11px; color: var(--sb-danger); }
.sb-check { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.sb-enum-group { display: flex; flex-wrap: wrap; gap: 6px; }
.sb-enum-btn {
  padding: 4px 8px; border-radius: 6px; border: 1px solid var(--sb-border);
  background: var(--sb-bg); color: var(--sb-text); font-size: 12px; cursor: pointer;
}
.sb-enum-btn[aria-pressed="true"] {
  background: var(--sb-accent-soft); border-color: var(--sb-accent); color: var(--sb-accent-text); font-weight: 600;
}
.sb-empty { padding: 28px 14px; text-align: center; color: var(--sb-text-muted); }

.sb-overlay {
  position: fixed; inset: 0; z-index: 99999;
  background: rgba(11, 15, 23, 0.72); backdrop-filter: blur(4px);
  display: none; align-items: center; justify-content: center; padding: 24px;
}
.sb-overlay[data-open="true"] { display: flex; }
.sb-overlay-card {
  width: min(760px, 100%); max-height: 82vh; overflow: auto;
  background: var(--sb-surface); border: 1px solid var(--sb-danger-border);
  border-radius: 12px; padding: 18px 20px; box-shadow: var(--sb-shadow);
  display: flex; flex-direction: column; gap: 12px;
}
.sb-overlay-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.sb-overlay-title { margin: 0; font-size: 15px; color: var(--sb-danger); font-weight: 700; }
.sb-overlay-pre {
  margin: 0; padding: 12px; border-radius: 8px; overflow: auto;
  background: var(--sb-danger-bg); color: var(--sb-text);
  font-family: var(--sb-mono); font-size: 12px; white-space: pre-wrap; word-break: break-word;
}
@media (max-width: 1080px) {
  .sb-link-hint { display: none; }
  .sb-shell { grid-template-columns: 220px 1fr 290px; }
}
`;
