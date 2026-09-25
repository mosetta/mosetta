// The settings-form field for a string with inline markup: a growing textarea and three buttons
// that wrap the selection in the grammar's marks — **bold**, *italic*, [text](url). No
// contentEditable, no preview inside the field: the canvas beside the form IS the preview. The
// field asks for focus on mount when told to, so picking a block in the tree lands the cursor
// where the writing happens.
import { useEffect, useRef, type TextareaHTMLAttributes } from 'react';
import { cn } from '../cn';

export interface IInlineFieldProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> {
  readonly value: string;
  readonly onValueChange: (next: string) => void;
  /** take the focus on mount (the tree just picked this block) */
  readonly focusOnMount?: boolean;
  /** how a link's target is asked for; default: window.prompt */
  readonly askHref?: () => string | null;
  /**
   * The field's standing against REFERENCES, when the form knows it: the text may come from a
   * provider (i18n) rather than being written here. Shown as a mark with the one action that
   * makes sense — link to a provider the block can reach, or unlink back to plain text.
   */
  readonly binding?: IInlineFieldBinding | null;
}

export interface IInlineFieldBinding {
  /** the provider the text comes from; null while the text is written here */
  readonly provider: string | null;
  /** the providers the block can reach */
  readonly providers: readonly string[];
  bind(provider: string): void;
  unbind(): void;
}

type TMark = { readonly kind: 'bold' | 'italic' | 'link'; readonly label: string; readonly title: string };

const MARKS: readonly TMark[] = [
  { kind: 'bold', label: 'B', title: 'Bold (**text**)' },
  { kind: 'italic', label: 'I', title: 'Italic (*text*)' },
  { kind: 'link', label: '⛓', title: 'Link ([text](url))' },
];

/** the string with the selection wrapped; the caret lands after the closing mark */
export function wrapSelection(value: string, start: number, end: number, kind: TMark['kind'], href = ''): { next: string; caret: number } {
  const picked = value.slice(start, end);
  const wrapped = kind === 'bold' ? `**${picked || 'bold'}**`
    : kind === 'italic' ? `*${picked || 'italic'}*`
      : `[${picked || 'link'}](${href})`;
  return { next: value.slice(0, start) + wrapped + value.slice(end), caret: start + wrapped.length };
}

const MARK_CLASS = 'dui:inline-flex dui:h-7 dui:min-w-7 dui:items-center dui:justify-center dui:rounded-md dui:border dui:border-input dui:px-2 dui:text-xs dui:font-semibold dui:hover:bg-accent';

function BindingMark({ binding }: { binding: IInlineFieldBinding }) {
  if (binding.provider) {
    return (
      <span className="dui:ml-auto dui:inline-flex dui:items-center dui:gap-1 dui:text-xs dui:text-muted-foreground"
            data-inline-binding={binding.provider}>
        linked · {binding.provider}
        <button type="button"
                className={MARK_CLASS}
                title="Unlink: keep the text here, as it reads in the original"
                data-inline-unbind
                onClick={() => binding.unbind()}>
          unlink
        </button>
      </span>
    );
  }
  if (!binding.providers.length) return null;
  return (
    <span className="dui:ml-auto dui:inline-flex dui:items-center dui:gap-1">
      {binding.providers.map((provider) => (
        <button key={provider}
                type="button"
                className={MARK_CLASS}
                title={`Link this text to ${provider}`}
                data-inline-bind={provider}
                onClick={() => binding.bind(provider)}>
          link · {provider}
        </button>
      ))}
    </span>
  );
}

export function InlineField({ value, onValueChange, focusOnMount, askHref, binding, className, ...props }: IInlineFieldProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focusOnMount) ref.current?.focus();
  }, [focusOnMount]);
  // the textarea follows its content: an article paragraph is longer than one row
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  const apply = (kind: TMark['kind']) => {
    const el = ref.current;
    if (!el) return;
    let href = '';
    if (kind === 'link') {
      const asked = (askHref ?? ((): string | null => (typeof window !== 'undefined' ? window.prompt('Link address') : null)))();
      if (asked === null) return;
      href = asked.trim();
    }
    const { next, caret } = wrapSelection(value, el.selectionStart, el.selectionEnd, kind, href);
    onValueChange(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };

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
                  onMouseDown={(e) => e.preventDefault()} // keep the textarea's selection alive
                  onClick={() => apply(mark.kind)}>
            {mark.label}
          </button>
        ))}
        {binding ? <BindingMark binding={binding} /> : null}
      </div>
      <textarea ref={ref}
                className={cn(
                  'dui:flex dui:min-h-9 dui:w-full dui:resize-none dui:rounded-md dui:border dui:border-input dui:bg-transparent',
                  'dui:px-3 dui:py-1.5 dui:text-sm dui:shadow-sm dui:outline-none dui:focus-visible:ring-2 dui:focus-visible:ring-ring',
                  className,
                )}
                rows={1}
                value={value ?? ''}
                onChange={(e) => onValueChange(e.target.value)}
                {...props} />
    </div>
  );
}
