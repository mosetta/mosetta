// The settings-form field for a string with inline markup: a growing textarea and three buttons
// that wrap the selection in the grammar's marks — **bold**, *italic*, [text](url). No
// contentEditable, no preview inside the field: the canvas beside the form IS the preview.
import { useEffect, useRef, type ReactElement, type TextareaHTMLAttributes } from 'react';
import { ClassNames } from '../cn';
import { InlineMarkup, type TInlineMarkKind } from '../inline';

export interface IInlineFieldProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> {
  readonly value: string;
  readonly onValueChange: (next: string) => void;
  /** take the focus on mount (the tree just picked this block) */
  readonly focusOnMount?: boolean;
  /** how a link's target is asked for; default: window.prompt */
  readonly askHref?: () => string | null;
  /** the least height, in rows of text — writing needs room to see a paragraph (default 5) */
  readonly minRows?: number;
}

interface IMarkButton {
  readonly kind: TInlineMarkKind;
  readonly label: string;
  readonly title: string;
}

const MARKS: readonly IMarkButton[] = [
  { kind: 'bold', label: 'B', title: 'Bold (**text**)' },
  { kind: 'italic', label: 'I', title: 'Italic (*text*)' },
  { kind: 'link', label: '⛓', title: 'Link ([text](url))' },
];

/** the textarea as tall as its text: the content height plus its own borders (border-box) */
function fitHeight(el: HTMLTextAreaElement): void {
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
}

function promptHref(askHref?: () => string | null): string | null {
  if (askHref) return askHref();
  return typeof window !== 'undefined' ? window.prompt('Link address') : null;
}

const MARK_CLASS = 'dui:inline-flex dui:h-7 dui:min-w-7 dui:items-center dui:justify-center dui:rounded-md dui:border dui:border-input dui:px-2 dui:text-xs dui:font-semibold dui:hover:bg-accent';

export function InlineField({
  value,
  onValueChange,
  focusOnMount,
  askHref,
  minRows = 5,
  className,
  ...props
}: IInlineFieldProps): ReactElement {
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (focusOnMount) ref.current?.focus();
  }, [focusOnMount]);

  useEffect(() => {
    if (ref.current) fitHeight(ref.current);
  }, [value]);

  useEffect(() => {
    const el = ref.current;
    const Observer = el?.ownerDocument.defaultView?.ResizeObserver;
    if (!el || !Observer) return undefined;
    let width = el.clientWidth;
    const observer = new Observer(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fitHeight(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  function applyMark(kind: TInlineMarkKind): void {
    const el = ref.current;
    if (!el) return;
    let href = '';
    if (kind === 'link') {
      const asked = promptHref(askHref);
      if (asked === null) return;
      href = asked.trim();
    }
    const { next, caret } = InlineMarkup.wrapSelection({
      value,
      start: el.selectionStart,
      end: el.selectionEnd,
      kind,
      href,
    });
    onValueChange(next);
    const frame = el.ownerDocument.defaultView?.requestAnimationFrame ?? requestAnimationFrame;
    frame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  }

  return (
    <div className="dui:flex dui:flex-col dui:gap-1">
      <div className="dui:flex dui:gap-1"
           data-inline-toolbar>
        {MARKS.map((mark) => (
          <button key={mark.kind}
                  type="button"
                  className={MARK_CLASS}
                  title={mark.title}
                  aria-label={mark.title}
                  data-inline-mark={mark.kind}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applyMark(mark.kind)}>
            {mark.label}
          </button>
        ))}
      </div>
      <textarea ref={ref}
                className={ClassNames.join(
                  'dui:flex dui:min-h-9 dui:w-full dui:resize-none dui:rounded-md dui:border dui:border-input dui:bg-transparent',
                  'dui:px-3 dui:py-1.5 dui:text-sm dui:shadow-sm dui:outline-none dui:focus-visible:ring-2 dui:focus-visible:ring-ring',
                  className,
                )}
                rows={minRows}
                data-wide-field=""
                value={value ?? ''}
                onChange={(e) => onValueChange(e.target.value)}
                {...props} />
    </div>
  );
}
