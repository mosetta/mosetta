// Transient NOTICES in the top-right corner — icon plus a line of text — for the gestures whose
// outcome is otherwise invisible at the pointer: copy/cut/paste and undo/redo. A service of the
// workbench like the autosave and the hotkeys, and deliberately PLAIN DOM: no panel may own the
// layer (panels close), and a service that draws its own fixed container on the body needs no
// react host and no module-scoped css — one injected style tag, prefixed class names.
import { DiContainer, SingleDiToken } from '@mosetta/di';
import { PREVIEW_TYPE_TOKEN } from '@mosetta/runtime/client';

export type TNoticeKind = 'copy' | 'cut' | 'paste' | 'undo' | 'redo' | 'move' | 'fork' | 'link' | 'publish' | 'refuse' | 'delete';

/** how long a notice stands before it fades */
const NOTICE_MS = 2400;

const STROKE = 'fill="none" stroke="currentColor" stroke-width="1.6"';

// the same glyphs the canvas bar wears — one visual language for the action and its receipt
const ICONS: Record<TNoticeKind, string> = {
  copy: `<svg viewBox="0 0 16 16"><rect x="5.6" y="5.6" width="7.6" height="7.6" rx="1.4" ${STROKE}/>`
    + `<path d="M3 10.4V4.4A1.6 1.6 0 0 1 4.6 2.8h6" ${STROKE}/></svg>`,
  cut: `<svg viewBox="0 0 16 16"><circle cx="4" cy="4.2" r="2" ${STROKE}/><circle cx="4" cy="11.8" r="2" ${STROKE}/>`
    + `<path d="M13.4 2.6L5.6 10.7M5.6 5.3l3.2 3.3M9.9 9.6l3.5 3.8" ${STROKE}/></svg>`,
  paste: '<svg viewBox="0 0 16 16"><path d="M10.4 2.9h1.2A1.4 1.4 0 0 1 13 4.3v9A1.4 1.4 0 0 1 11.6 14.7H4.4'
    + `A1.4 1.4 0 0 1 3 13.3v-9A1.4 1.4 0 0 1 4.4 2.9h1.2" ${STROKE}/>`
    + `<rect x="5.5" y="1.4" width="5" height="2.9" rx="0.7" ${STROKE}/></svg>`,
  undo: `<svg viewBox="0 0 16 16"><path d="M2 4.7v4h4" ${STROKE}/><path d="M14 11.3a6 6 0 0 0-10-4.4L2 8.7" ${STROKE}/></svg>`,
  redo: `<svg viewBox="0 0 16 16"><path d="M14 4.7v4h-4" ${STROKE}/><path d="M2 11.3a6 6 0 0 1 10-4.4L14 8.7" ${STROKE}/></svg>`,
  move: `<svg viewBox="0 0 16 16"><path d="M8 2.5v11M2.5 8h11" ${STROKE}/>`
    + `<path d="M6 4.5L8 2.5l2 2M6 11.5L8 13.5l2-2M4.5 6L2.5 8l2 2M11.5 6L13.5 8l-2 2" ${STROKE}/></svg>`,
  fork: `<svg viewBox="0 0 16 16"><circle cx="4" cy="3.5" r="1.8" ${STROKE}/><circle cx="12" cy="3.5" r="1.8" ${STROKE}/>`
    + `<circle cx="8" cy="12.5" r="1.8" ${STROKE}/><path d="M4 5.3v1.2a3 3 0 0 0 3 3h2a3 3 0 0 0 3-3V5.3M8 9.5v1.2" ${STROKE}/></svg>`,
  link: `<svg viewBox="0 0 16 16"><path d="M6.8 9.2a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-1 1" ${STROKE}/>`
    + `<path d="M9.2 6.8a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l1-1" ${STROKE}/></svg>`,
  publish: `<svg viewBox="0 0 16 16"><path d="M8 12.6V4M4.6 7.2L8 3.6l3.4 3.6" ${STROKE}/><path d="M3 13.6h10" ${STROKE}/></svg>`,
  refuse: `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.6" ${STROKE}/><path d="M4.4 4.4l7.2 7.2" ${STROKE}/></svg>`,
  delete: `<svg viewBox="0 0 16 16"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 8.5h5.6l.7-8.5M6.7 7v3.7M9.3 7v3.7" ${STROKE}/></svg>`,
};

const STYLE = `
.mosetta-notices { position: fixed; top: 12px; right: 12px; z-index: 2147483100; display: flex;
  flex-direction: column; align-items: flex-end; gap: 8px; pointer-events: none; }
.mosetta-notice { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-radius: 6px;
  background: #27272a; color: #ffffff; font: 13px/18px ui-sans-serif, system-ui, sans-serif;
  box-shadow: 0 4px 12px rgb(0 0 0 / 15%); opacity: 0; transform: translateY(-6px);
  transition: opacity 0.2s ease, transform 0.2s ease; }
.mosetta-notice--shown { opacity: 1; transform: translateY(0); }
.mosetta-notice__icon { display: flex; }
.mosetta-notice__icon svg { width: 14px; height: 14px; display: block; }
.mosetta-notice__trace { pointer-events: auto; margin-left: 4px; padding: 2px 6px; border-radius: 4px;
  border: 1px solid rgba(255 255 255 / 24%); background: rgba(255 255 255 / 10%); color: inherit;
  font: 11px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; cursor: pointer; }
.mosetta-notice__trace:hover { background: rgba(255 255 255 / 18%); }
`;

/** "Copied 2 blocks" and its kin — the counts every clipboard notice speaks in */
export function blocksLabel(verb: string, count: number): string {
  return `${verb} ${count} block${count === 1 ? '' : 's'}`;
}

export class EditingNotices {
  private container: HTMLElement | null = null;

  show(kind: TNoticeKind, text: string, traceId?: string): void {
    const toast = document.createElement('div');
    toast.className = 'mosetta-notice';
    toast.setAttribute('data-test-id', 'notice');
    toast.setAttribute('data-notice-kind', kind);
    const icon = document.createElement('span');
    icon.className = 'mosetta-notice__icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = ICONS[kind];
    const label = document.createElement('span');
    label.textContent = text;
    toast.append(icon, label);
    const cleanTraceId = traceId?.trim();
    if (cleanTraceId) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'mosetta-notice__trace';
      copyBtn.setAttribute('data-test-id', 'notice-trace-copy');
      copyBtn.setAttribute('data-trace-id', cleanTraceId);
      copyBtn.textContent = `Copy ID (${cleanTraceId.slice(0, 8)})`;
      copyBtn.addEventListener('click', () => {
        void navigator.clipboard?.writeText(cleanTraceId).then(() => {
          copyBtn.textContent = 'Copied';
        }).catch(() => undefined);
      });
      toast.append(copyBtn);
    }
    this.host().appendChild(toast);
    // the shown class lands a frame later, so the slide-in transition has a state to start from.
    // The WINDOW's rAF, not the bare global: this service runs wherever the workbench realm is
    // mounted, and a bare name resolves against the module's own realm (node in the jsdom e2e)
    window.requestAnimationFrame(() => toast.classList.add('mosetta-notice--shown'));
    setTimeout(() => {
      toast.classList.remove('mosetta-notice--shown');
      setTimeout(() => toast.remove(), 300);
    }, cleanTraceId ? NOTICE_MS * 2.5 : NOTICE_MS);
  }

  private host(): HTMLElement {
    if (this.container?.isConnected) return this.container;
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.appendChild(style);
    this.container = document.createElement('div');
    this.container.className = 'mosetta-notices';
    this.container.setAttribute('data-test-id', 'notices');
    document.body.appendChild(this.container);
    return this.container;
  }
}

export const EDITING_NOTICES_TOKEN = new SingleDiToken<EditingNotices>('@mosetta/editor/editing-notices');

/**
 * The workbench's notices, or null where they must stay silent: server renders, and preview
 * containers — a palette specimen performing its demo gestures must not toast over the editor.
 */
export function noticesOf(di: DiContainer): EditingNotices | null {
  if (typeof window === 'undefined') return null;
  if (di.hasByToken(PREVIEW_TYPE_TOKEN) && di.getByToken(PREVIEW_TYPE_TOKEN) !== null) return null;
  if (!di.hasByToken(EDITING_NOTICES_TOKEN)) di.registerValueOfToken(EDITING_NOTICES_TOKEN, new EditingNotices());
  return di.getByToken(EDITING_NOTICES_TOKEN);
}
