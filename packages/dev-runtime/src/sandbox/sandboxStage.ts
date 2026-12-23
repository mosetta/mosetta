// Virtual live stage document store and HTML bridge for the offline palette sandbox.
import crypto from 'node:crypto';
import type { IBlueprintNode } from '@mosetta/core';
import { buildSandboxStageBridgeScript } from './sandboxStageBridge.mjs';

export const SANDBOX_PAGE_NAME = 'mosettaSandbox';
export const SANDBOX_STAGE_PATH = '/__mosetta_sandbox__/stage';
export const SANDBOX_VERSION_PREFIX = `pages/${SANDBOX_PAGE_NAME}/versions/`;
export const SANDBOX_PUBLIC_DOC_PREFIX = `/__mosetta__/pages/${SANDBOX_PAGE_NAME}/`;

const MAX_STAGE_DOCS = 32;
const STAGE_ID_RE = /^sb[a-f0-9]{10,24}$/;

const SHARED_SINGLETONS = {
  react: { singleton: true },
  'react-dom': { singleton: true },
  scheduler: { singleton: true },
  '@mosetta/di': { singleton: true },
  '@mosetta/runtime': { singleton: true },
};

export interface ISandboxStageSpec {
  readonly rootRef: string;
  readonly tileRef: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly children?: readonly IBlueprintNode[];
  readonly previewTree?: {
    readonly reference?: string;
    readonly children: readonly IBlueprintNode[];
  } | null;
}

export interface ISandboxStageRecord {
  readonly id: string;
  readonly rev: number;
  readonly doc: Record<string, unknown>;
  readonly docJson: string;
  readonly theme: 'light' | 'dark';
}

/** Bounded in-memory LRU store holding transient sandbox live-stage blueprint revisions. */
export class SandboxStageStore {
  private readonly docs = new Map<string, ISandboxStageRecord>();

  private readonly byRev = new Map<number, ISandboxStageRecord>();

  private revSeq = 0;

  private activeRecord: ISandboxStageRecord | null = null;

  get active(): ISandboxStageRecord | null {
    return this.activeRecord;
  }

  put(doc: Record<string, unknown>, theme: 'light' | 'dark'): ISandboxStageRecord {
    const id = `sb${crypto.randomBytes(6).toString('hex')}`;
    const rev = ++this.revSeq;
    const record: ISandboxStageRecord = { id, rev, doc, docJson: JSON.stringify(doc), theme };
    if (this.docs.size >= MAX_STAGE_DOCS) {
      const oldest = this.docs.keys().next().value;
      if (oldest !== undefined) {
        const evicted = this.docs.get(oldest);
        this.docs.delete(oldest);
        if (evicted) this.byRev.delete(evicted.rev);
      }
    }
    this.docs.set(id, record);
    this.byRev.set(rev, record);
    this.activeRecord = record;
    return record;
  }

  get(id: string): ISandboxStageRecord | null {
    if (!STAGE_ID_RE.test(id)) return null;
    const hit = this.docs.get(id);
    if (!hit) return null;
    this.docs.delete(id);
    this.docs.set(id, hit);
    return hit;
  }

  activate(id: string): ISandboxStageRecord | null {
    const hit = this.get(id);
    if (!hit) return null;
    this.activeRecord = hit;
    return hit;
  }

  update(id: string, doc: Record<string, unknown>, theme: 'light' | 'dark'): ISandboxStageRecord | null {
    const existing = this.get(id);
    if (!existing) return null;
    const rev = ++this.revSeq;
    const updated: ISandboxStageRecord = { id, rev, doc, docJson: JSON.stringify(doc), theme };
    this.byRev.delete(existing.rev);
    this.docs.set(id, updated);
    this.byRev.set(rev, updated);
    if (this.activeRecord?.id === id) this.activeRecord = updated;
    return updated;
  }

  getByRevision(rev: number): ISandboxStageRecord | null {
    return this.byRev.get(rev) ?? null;
  }

  getByContentKey(keyPart: string): string | null {
    if (!keyPart.startsWith(SANDBOX_VERSION_PREFIX) || !keyPart.endsWith('.json')) return null;
    const rev = Number(keyPart.slice(SANDBOX_VERSION_PREFIX.length, -'.json'.length));
    if (!Number.isInteger(rev) || rev < 1) return null;
    return this.byRev.get(rev)?.docJson ?? null;
  }

  getByPublicDocPath(reqPath: string): string | null {
    if (!reqPath.startsWith(SANDBOX_PUBLIC_DOC_PREFIX) || !reqPath.endsWith('.json')) return null;
    const rev = Number(reqPath.slice(SANDBOX_PUBLIC_DOC_PREFIX.length, -'.json'.length));
    if (!Number.isInteger(rev) || rev < 1) return null;
    return this.byRev.get(rev)?.docJson ?? null;
  }
}

/** Builds a Mosetta blueprint document for rendering a single tile or preview tree through real live SSR. */
export function buildSandboxStageDocument(spec: ISandboxStageSpec): Record<string, unknown> {
  const reference = spec.previewTree?.reference || spec.rootRef;
  const children = spec.previewTree?.children
    ? spec.previewTree.children
    : [
      {
        id: 'sandbox-tile',
        reference: spec.tileRef,
        settings: spec.settings ?? {},
        children: spec.children ?? [],
      },
    ];
  return {
    id: SANDBOX_PAGE_NAME,
    name: SANDBOX_PAGE_NAME,
    reference,
    pattern: SANDBOX_STAGE_PATH,
    ssr: true,
    settings: {
      versions: {
        shared: SHARED_SINGLETONS,
      },
    },
    children,
  };
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Injects sandbox theme attributes and the live settings update bridge into an SSR HTML document. */
export function injectSandboxStageBridge(html: string, theme: 'light' | 'dark'): string {
  const safeTheme = theme === 'dark' ? 'dark' : 'light';
  const themedHtml = html.replace(
    /<html\b([^>]*)>/i,
    (_match, attrs: string) => `<html${attrs} data-theme="${safeTheme}" style="color-scheme:${safeTheme}">`,
  );
  const styleTag = [
    '<style id="mosettaSandboxStageStyle">',
    'html[data-theme="dark"]{background:#0d1117;color:#e6edf3;}',
    'html[data-theme="light"]{background:#ffffff;color:#0f172a;}',
    'body{margin:0;padding:16px;min-height:100vh;box-sizing:border-box;background:transparent;}',
    '</style>',
  ].join('');
  const scriptTag = `<script id="mosettaSandboxBridge">${buildSandboxStageBridgeScript()}</script>`;
  const withStyle = themedHtml.includes('</head>')
    ? themedHtml.replace('</head>', `${styleTag}</head>`)
    : styleTag + themedHtml;
  const bodyEnd = withStyle.lastIndexOf('</body>');
  if (bodyEnd === -1) return withStyle + scriptTag;
  return `${withStyle.slice(0, bodyEnd)}${scriptTag}${withStyle.slice(bodyEnd)}`;
}

/** Client-rendered stage fallback for pure tile libraries that do not define a root component side. */
export function renderClientFallbackStageHtml(options: {
  readonly tileRef: string;
  readonly theme: 'light' | 'dark';
}): string {
  const safeTheme = options.theme === 'dark' ? 'dark' : 'light';
  const safeRef = escapeAttr(options.tileRef);
  return `<!doctype html>
<html lang="en" data-theme="${safeTheme}" style="color-scheme:${safeTheme}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sandbox Stage</title>
  <style>
    html[data-theme="dark"]{background:#0d1117;color:#e6edf3;}
    html[data-theme="light"]{background:#ffffff;color:#0f172a;}
    body{margin:0;padding:24px;font:14px/1.5 system-ui,-apple-system,sans-serif;}
    .sandbox-no-root{border:1px dashed currentColor;opacity:.85;border-radius:10px;padding:18px;}
  </style>
</head>
<body>
  <div id="root" class="sandbox-no-root" data-sandbox-tile="${safeRef}">
    <strong>${safeRef}</strong>
    <p>This palette has no root component (<code>tiles/main/main.component.tsx</code>) for SSR preview.</p>
  </div>
</body>
</html>`;
}
