// A "?" help point: a small button set beside a heading that opens a short explanation with a link
// to the guide telling the whole story. A click, Enter, Space or a tap opens it; Escape closes it
// and returns focus to the button; a click elsewhere or leaving it with Tab closes it too.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ClassNames } from '../cn';
import { HelpPopoverModel } from '../helpPopoverModel';
import type { IHelpPopoverPlacement } from '../helpPopoverModel';

export interface IHelpPopoverProps {
  /** what is explained: the button is announced as "About <label>" and the panel is named the same */
  readonly label: string;
  /** two lines that say what it is */
  readonly summary: ReactNode;
  /** the page of the documentation that tells the whole story; it opens in a new tab */
  readonly href: string;
  /** the words of the link; "Read guide →" when omitted */
  readonly linkLabel?: string;
  /** what the pointer is told before the click; shown only while the panel is closed */
  readonly tooltip?: string;
  /** which of many help points this is, kept in `data-help-topic` next to the test ids */
  readonly topic?: string;
  readonly className?: string;
  /** the CSS scope of the caller's module: the panel is portaled out of it and would lose its styles */
  readonly scopeClassName?: string;
  /** names the test ids: the button is `<testId>`, the panel `<testId>-popover`, the link `<testId>-link` */
  readonly testId?: string;
  /** the document the panel is portaled in; this one when omitted */
  readonly portalHost?: Document;
}

interface IHelpPopoverRefs {
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly panel: RefObject<HTMLDivElement | null>;
}

interface IHelpPanelProps {
  readonly id: string;
  readonly label: string;
  readonly summary: ReactNode;
  readonly href: string;
  readonly linkLabel: string;
  readonly topic?: string;
  readonly testId: string;
  readonly theme?: string;
  readonly placement: IHelpPopoverPlacement | null;
  readonly scopeClassName?: string;
  readonly host: HTMLElement;
  readonly panelRef: RefObject<HTMLDivElement | null>;
  readonly onTabOut: () => void;
}

/** the theme around the button: the panel is portaled past the element that carries it */
function themeAround(button: HTMLElement | null): string | undefined {
  const themed = button?.closest('[data-theme]');
  return themed?.getAttribute('data-theme') ?? undefined;
}

function insideEither(refs: IHelpPopoverRefs, target: EventTarget | null): boolean {
  const node = target as Node | null;
  if (!node) return false;
  return Boolean(refs.trigger.current?.contains(node) || refs.panel.current?.contains(node));
}

/** measures the button and the panel and keeps the panel beside the button while the page scrolls or resizes */
function useHelpPlacement(open: boolean, refs: IHelpPopoverRefs): IHelpPopoverPlacement | null {
  const [placement, setPlacement] = useState<IHelpPopoverPlacement | null>(null);

  const measure = useCallback((): void => {
    const trigger = refs.trigger.current;
    const panel = refs.panel.current;
    const scope = trigger?.ownerDocument.defaultView;
    if (!trigger || !panel || !scope) return;
    const rect = trigger.getBoundingClientRect();
    const next = HelpPopoverModel.placement(
      { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
      { width: panel.offsetWidth, height: panel.offsetHeight },
      { width: scope.innerWidth, height: scope.innerHeight },
    );
    // A scroll that leaves the two where they were must not draw the panel again.
    setPlacement((prev) => (prev && prev.top === next.top && prev.left === next.left && prev.placement === next.placement ? prev : next));
  }, [refs.trigger, refs.panel]);

  useLayoutEffect(() => {
    if (open) measure();
    else setPlacement(null);
  }, [open, measure]);

  useEffect(() => {
    if (!open) return undefined;
    const view = refs.trigger.current?.ownerDocument.defaultView;
    if (!view) return undefined;
    view.addEventListener('resize', measure);
    view.addEventListener('scroll', measure, true);
    return () => {
      view.removeEventListener('resize', measure);
      view.removeEventListener('scroll', measure, true);
    };
  }, [open, refs.trigger, measure]);

  return placement;
}

/** closes an open panel: a pointer press elsewhere, Escape (which also returns focus to the button), or the window losing focus */
function useHelpDismiss(open: boolean, refs: IHelpPopoverRefs, close: (restoreFocus: boolean) => void): void {
  useEffect(() => {
    if (!open) return undefined;
    // `open` is true from the render on, so the panel is already in the document here
    const doc = refs.panel.current?.ownerDocument ?? document;
    const view = doc.defaultView;
    const onPointerDown = (event: Event): void => {
      if (!insideEither(refs, event.target)) close(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    // A tap into the canvas iframe, another application or the new tab of the guide is no pointer
    // press in this document: the window losing focus is what they have in common.
    const onBlur = (): void => close(false);
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('keydown', onKeyDown, true);
    view?.addEventListener('blur', onBlur);
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('keydown', onKeyDown, true);
      view?.removeEventListener('blur', onBlur);
    };
  }, [open, refs.trigger, refs.panel, close]);
}

/** The explanation itself, portaled to the end of the document: a named dialog that takes focus, the two lines, and the link. */
function HelpPanel(props: IHelpPanelProps): ReactElement {
  const summaryId = useId();
  const panel = (
    <div ref={props.panelRef}
         id={props.id}
         className="nc-help-popover dui-root"
         role="dialog"
         aria-label={`About ${props.label}`}
         aria-describedby={summaryId}
         tabIndex={-1}
         data-placement={props.placement?.placement}
         data-help-topic={props.topic}
         data-test-id={`${props.testId}-popover`}
         style={props.placement ? { top: props.placement.top, left: props.placement.left } : undefined}
         onKeyDown={(event) => {
           if (event.key === 'Tab') props.onTabOut();
         }}>
      <p className="nc-help-popover__text"
         id={summaryId}>{props.summary}</p>
      <a className="nc-help-popover__link"
         href={props.href}
         target="_blank"
         rel="noopener"
         data-help-topic={props.topic}
         data-test-id={`${props.testId}-link`}>
        {props.linkLabel}
        <span className="nc-help-popover__new-tab">(opens in a new tab)</span>
      </a>
    </div>
  );
  // A module's css reaches only what sits inside its scope class, and the panel is portaled out of
  // the module: the class goes on a box-less wrapper around the panel, which also carries the theme.
  return createPortal(
    <div className={ClassNames.join(props.scopeClassName)}
         data-theme={props.theme}
         style={{ display: 'contents' }}>
      {panel}
    </div>,
    props.host,
  );
}

export function HelpPopover({
  label,
  summary,
  href,
  linkLabel = 'Read\u00A0guide\u00A0→',
  tooltip,
  topic,
  className,
  scopeClassName,
  testId = 'help-point',
  portalHost,
}: IHelpPopoverProps): ReactElement {
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState<string | undefined>(undefined);
  const refs: IHelpPopoverRefs = { trigger: triggerRef, panel: panelRef };
  const host = portalHost?.body ?? (typeof document !== 'undefined' ? document.body : null);

  const close = useCallback((restoreFocus: boolean): void => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const toggle = (): void => {
    if (open) {
      close(true);
      return;
    }
    setTheme(themeAround(triggerRef.current));
    setOpen(true);
  };

  const placement = useHelpPlacement(open, refs);
  useHelpDismiss(open, refs, close);

  useLayoutEffect(() => {
    if (open) panelRef.current?.focus();
  }, [open]);

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    // the button would also turn these keys into a click: one press, one toggle
    event.preventDefault();
    toggle();
  };

  return (
    <>
      <button ref={triggerRef}
              type="button"
              className={ClassNames.join('nc-help', className)}
              aria-label={`About ${label}`}
              aria-haspopup="dialog"
              aria-expanded={open}
              aria-controls={open ? panelId : undefined}
              data-help-topic={topic}
              data-tooltip={open ? undefined : tooltip}
              data-test-id={testId}
              onClick={toggle}
              onKeyDown={onTriggerKeyDown}>
        <span className="nc-help__mark"
              aria-hidden="true">?</span>
      </button>
      {open && host ? (
        <HelpPanel id={panelId}
                   label={label}
                   summary={summary}
                   href={href}
                   linkLabel={linkLabel}
                   topic={topic}
                   testId={testId}
                   theme={theme}
                   placement={placement}
                   scopeClassName={scopeClassName}
                   host={host}
                   panelRef={panelRef}
                   // The panel is portaled to the end of the document: leaving it with Tab goes on
                   // from the button, where the page's own order continues.
                   onTabOut={() => close(true)} />
      ) : null}
    </>
  );
}
