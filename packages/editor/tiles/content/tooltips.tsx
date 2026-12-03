// The workbench's TOOLTIPS: one mechanism for every panel. An element says what a click on it
// will do in `data-tooltip`; the panel wraps its root in <TooltipHost>, which shows that text
// the moment the pointer (or the keyboard focus) lands on the element — no delay, unlike the
// browser's native `title`, which waits a second and looks like a different application.
//
// Delegated, not per element: the host listens once (React events bubble through portals too,
// so a dialog a panel portals out still gets its tooltips) and the innermost `data-tooltip` wins —
// a button inside a clickable row explains the button, the rest of the row explains the row.
//
// The bubble is portalled onto the document body, positioned `fixed` next to the element: the
// panels scroll and clip, and a tooltip drawn inside them would be cut at their edge. Its look is
// INLINE, not a stylesheet, so it is the same whichever module shows it (a fallback included).
// Its text size is the workbench scale's (workbenchScale.css): the bubble is wrapped in the scope
// class of the module around the element — a module's css reaches only inside that class, and
// the scale's variables with it. No getComputedStyle: it is slow, and in a test DOM it can hang.
import { CSSProperties, ReactElement, ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { placeTooltip } from './tooltipPlacement';

export const TOOLTIP_ATTR = 'data-tooltip';

function tooltipTargetOf(node: EventTarget | null): HTMLElement | null {
  const el = node && (node as Node).nodeType === 1 ? (node as Element) : (node as Node | null)?.parentElement ?? null;
  const target = el?.closest(`[${TOOLTIP_ATTR}]`) ?? null;
  return target && target.getAttribute(TOOLTIP_ATTR) ? (target as HTMLElement) : null;
}

const BUBBLE_STYLE: CSSProperties = {
  position: 'fixed',
  top: 0,
  left: 0,
  zIndex: 10000,
  maxWidth: 320,
  padding: '4px 8px',
  borderRadius: 5,
  background: '#27272a',
  color: '#ffffff',
  fontFamily: 'ui-sans-serif, system-ui, sans-serif',
  fontSize: 'var(--mosetta-wb-font-xs, 12px)',
  lineHeight: 1.4,
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
  pointerEvents: 'none',
  boxShadow: '0 4px 12px rgb(0 0 0 / 20%)',
};

/** the scope class of the nearest module around the element ('' outside every module) */
function scopeClassOf(target: HTMLElement): string {
  for (let el: Element | null = target; el; el = el.parentElement) {
    for (const name of el.classList) {
      if (/^m-[a-zA-Z0-9_-]+-[0-9a-f]{8}$/.test(name)) return name;
    }
  }
  return '';
}

function Bubble({ target }: { target: HTMLElement }) {
  const ref = useRef<HTMLDivElement>(null);
  const [text, setText] = useState(() => target.getAttribute(TOOLTIP_ATTR) ?? '');
  // the element may change what it says while it is pointed at (an armed trash asks again)
  useEffect(() => {
    const Observer = target.ownerDocument.defaultView?.MutationObserver;
    setText(target.getAttribute(TOOLTIP_ATTR) ?? '');
    if (!Observer) return undefined;
    const observer = new Observer(() => setText(target.getAttribute(TOOLTIP_ATTR) ?? ''));
    observer.observe(target, { attributes: true, attributeFilter: [TOOLTIP_ATTR] });
    return () => observer.disconnect();
  }, [target]);
  // placed before paint, measured as rendered: no frame shows it anywhere else
  useLayoutEffect(() => {
    const el = ref.current;
    const view = target.ownerDocument.defaultView;
    if (!el || !view) return;
    const at = placeTooltip(target.getBoundingClientRect(), el.getBoundingClientRect(), { width: view.innerWidth, height: view.innerHeight });
    el.style.left = `${at.left}px`;
    el.style.top = `${at.top}px`;
  }, [target, text]);
  if (!text) return null;
  return createPortal(
    <div className={scopeClassOf(target)}
         style={{ display: 'contents' }}>
      <div ref={ref}
           style={BUBBLE_STYLE}
           role="tooltip"
           data-test-id="workbench-tooltip">
        {text}
      </div>
    </div>,
    target.ownerDocument.body,
  );
}

/**
 * Shows the `data-tooltip` of whatever element inside it is pointed at or focused. A layout-free
 * wrapper (display: contents) — put it around a panel's root.
 */
export function TooltipHost({ children }: { children: ReactNode }): ReactElement {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const follow = useCallback((node: EventTarget | null) => setTarget(tooltipTargetOf(node)), []);
  // a target that leaves the document (its row was re-rendered away) takes its bubble along
  useEffect(() => {
    if (!target) return undefined;
    const view = target.ownerDocument.defaultView;
    const check = () => {
      if (!target.isConnected) setTarget(null);
    };
    const hide = () => setTarget(null);
    const timer = view?.setInterval(check, 300);
    // anything that moves the element under the pointer makes the bubble lie about where it is
    view?.addEventListener('scroll', hide, true);
    view?.addEventListener('resize', hide);
    return () => {
      if (timer !== undefined) view?.clearInterval(timer);
      view?.removeEventListener('scroll', hide, true);
      view?.removeEventListener('resize', hide);
    };
  }, [target]);
  return (
    <div style={{ display: 'contents' }}
         onPointerOver={(e) => follow(e.target)}
         onPointerLeave={() => setTarget(null)}
         onFocus={(e) => follow(e.target)}
         onBlur={() => setTarget(null)}
         // the click happens — what it will do is no longer news, and the bubble would cover
         // whatever the click opens
         onPointerDown={() => setTarget(null)}>
      {children}
      {target ? <Bubble target={target} /> : null}
    </div>
  );
}
