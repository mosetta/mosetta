// Renders the offline palette sandbox shell HTML document.
import { buildSandboxClientScript } from './sandboxClientApp.mjs';
import { SANDBOX_STYLES } from './sandboxStyles.mjs';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Builds the self-contained HTML shell for the offline palette sandbox. */
export function renderSandboxShellHtml(paletteTitle = 'Mosetta Palette Sandbox'): string {
  const safeTitle = escapeHtml(paletteTitle);
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${safeTitle} — Mosetta Palette Sandbox</title>
  <style>${SANDBOX_STYLES}</style>
</head>
<body>
  <div class="sb-shell" data-test-id="sandbox-shell">
    <header class="sb-header" data-test-id="sandbox-header">
      <div class="sb-brand">
        <span class="sb-logo" aria-hidden="true">M</span>
        <h1 id="sbPaletteTitle">${safeTitle}</h1>
        <span id="sbPaletteVersion" class="sb-badge">v0.0.1</span>
        <span class="sb-badge sb-badge--accent">Offline Sandbox</span>
      </div>
      <div class="sb-link-hint" data-test-id="sandbox-link-hint">
        <span>Work inside a real site →</span>
        <code>mosetta link https://...</code>
        <button id="sbCopyLink" type="button" class="sb-btn">Copy</button>
        <a href="https://docs.mosetta.dev" target="_blank" rel="noreferrer">Docs</a>
      </div>
      <div class="sb-controls">
        <div class="sb-segmented" role="group" aria-label="Viewport">
          <button id="sbVpDesktop" type="button" data-test-id="sandbox-viewport-desktop" aria-pressed="true">Desktop</button>
          <button id="sbVpMobile" type="button" data-test-id="sandbox-viewport-mobile" aria-pressed="false">Mobile</button>
        </div>
        <div class="sb-segmented" role="group" aria-label="Theme">
          <button id="sbThemeLight" type="button" data-test-id="sandbox-theme-light" aria-pressed="true">Light</button>
          <button id="sbThemeDark" type="button" data-test-id="sandbox-theme-dark" aria-pressed="false">Dark</button>
        </div>
      </div>
    </header>

    <aside class="sb-sidebar" data-test-id="sandbox-sidebar">
      <div class="sb-sidebar-top">
        <input id="sbSearch" class="sb-search" type="search" placeholder="Filter tiles..." aria-label="Filter tiles">
      </div>
      <div id="sbTileList" class="sb-tile-list" data-test-id="sandbox-tile-list"></div>
    </aside>

    <main class="sb-center" data-test-id="sandbox-stage-panel">
      <div class="sb-stage-bar">
        <div class="sb-stage-title">
          <strong id="sbStageTitle">Select a tile</strong>
          <span id="sbStageRef" class="sb-stage-ref"></span>
        </div>
        <div class="sb-controls">
          <span id="sbSsrBadge" class="sb-badge" data-test-id="sandbox-ssr-badge">Idle</span>
          <button id="sbRerunSsr" type="button" class="sb-btn" data-test-id="sandbox-rerun-ssr">Re-run SSR</button>
        </div>
      </div>
      <div class="sb-stage-viewport">
        <div id="sbStageWrap" class="sb-stage-frame-wrap" data-viewport="desktop" data-test-id="sandbox-stage-wrap">
          <iframe id="sbStageFrame" class="sb-stage-frame" title="Tile Preview Stage" data-test-id="sandbox-stage-frame"></iframe>
        </div>
      </div>
    </main>

    <section class="sb-inspector" data-test-id="sandbox-inspector">
      <div class="sb-inspector-header">
        <div class="sb-brand">
          <h2 id="sbInspectorTitle">Settings</h2>
          <span id="sbInspectorMode" class="sb-badge" data-test-id="sandbox-inspector-mode">Schema</span>
        </div>
        <div class="sb-controls">
          <div class="sb-segmented" role="group" aria-label="Inspector mode">
            <button id="sbTabForm" type="button" data-test-id="sandbox-tab-form" aria-pressed="true">Form</button>
            <button id="sbTabJson" type="button" data-test-id="sandbox-tab-json" aria-pressed="false">JSON</button>
          </div>
          <button id="sbResetBtn" type="button" class="sb-btn" data-test-id="sandbox-reset-btn">Reset</button>
        </div>
      </div>
      <div id="sbInspectorBody" class="sb-inspector-body" data-test-id="sandbox-inspector-body"></div>
    </section>
  </div>

  <div id="sbOverlay" class="sb-overlay" data-open="false" data-test-id="sandbox-error-overlay" role="alertdialog" aria-modal="true">
    <div class="sb-overlay-card">
      <div class="sb-overlay-head">
        <h2 id="sbOverlayKind" class="sb-overlay-title">Build Error</h2>
        <button id="sbOverlayDismiss" type="button" class="sb-btn" data-test-id="sandbox-overlay-dismiss">Dismiss</button>
      </div>
      <pre id="sbOverlayText" class="sb-overlay-pre" data-test-id="sandbox-overlay-text"></pre>
    </div>
  </div>

  <script>${buildSandboxClientScript()}</script>
</body>
</html>`;
}
