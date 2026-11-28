// THE COMPOSER — the one element people put content in by: words typed, or said (dictation: the
// host's speech service, else the browser's own recognition), and — later — files attached. Every
// place that takes a person's words (the assistant's chat, the interview before a site moves in,
// a change asked of a plan, the landing's ask) uses it, so it works and looks the same everywhere.
import { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, ReactElement, ReactNode } from 'react';
import { DICTATION_WORDS, Dictation, useDictation } from '../dictation';
import type { IDictation, IDictationWords, TTranscribe } from '../dictation';

export interface IComposerLabels extends IDictationWords {
  /** the microphone's button, while nothing is recorded */
  readonly dictate: string;
  /** what the roomy composer's microphone says beside its icon */
  readonly say: string;
  readonly stop: string;
  readonly listening: string;
  /** what was said is being written out */
  readonly writing: string;
  /** the dictation language's switch */
  readonly language: string;
}

export const COMPOSER_LABELS: IComposerLabels = {
  ...DICTATION_WORDS,
  dictate: 'Dictate — press again when done',
  say: 'Say it',
  stop: 'Stop — the words appear in a moment',
  listening: 'Listening…',
  writing: 'Writing down what you said…',
  language: 'The language you dictate in',
};

export interface IComposerHandle {
  /** dictation ended and its words written in — the text as it then is */
  finish(): Promise<string>;
  focus(): void;
}

export interface IComposerProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly autoFocus?: boolean;
  readonly maxLength?: number;
  /** compact — a line growing up to a few (a chat); roomy — a box for a paragraph, the microphone named */
  readonly size?: 'compact' | 'roomy';
  /** the rows it starts with */
  readonly rows?: number;
  /** how tall it grows, in px */
  readonly maxHeight?: number;
  /** Enter sends (Shift+Enter: a new line); absent — Enter is a new line */
  readonly onSubmit?: () => void;
  /** how the host writes speech out; absent — the browser's own recognition, where it has one */
  readonly transcribe?: TTranscribe | null;
  /** the place's own buttons after the microphone: send, stop */
  readonly actions?: ReactNode;
  readonly labels?: Partial<IComposerLabels>;
  /** the dictation running or being written out — the place holds its own buttons meanwhile */
  readonly onDictating?: (dictating: boolean) => void;
  /** the field's test id — the box is `<id>-composer`, the microphone `<id>-mic` */
  readonly testId?: string;
  readonly className?: string;
}

const MicIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <rect x="5.5"
          y="1.8"
          width="5"
          height="8.4"
          rx="2.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4" />
    <path d="M3.2 7.6a4.8 4.8 0 0 0 9.6 0M8 12.4v2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round" />
  </svg>
);

interface IComposerMicProps {
  readonly dictation: IDictation;
  readonly words: IComposerLabels;
  readonly roomy: boolean;
  readonly testId?: string;
}

function ComposerMicControls({ dictation, words, roomy, testId }: IComposerMicProps): ReactElement {
  const micLabel = dictation.listening ? words.stop : dictation.busy ? words.writing : words.dictate;
  const roomyText = dictation.listening ? words.listening : dictation.busy ? words.writing : words.say;
  return (
    <>
      {dictation.listening && !dictation.lang ? (
        <span className="dui-composer__clock">{Dictation.formatClock(dictation.seconds)}</span>
      ) : null}
      {dictation.lang ? (
        <button type="button"
                className="dui-composer__lang"
                data-tooltip={words.language}
                title={words.language}
                onClick={dictation.nextLang}>
          {dictation.lang.split('-')[0].toUpperCase()}
        </button>
      ) : null}
      <button type="button"
              className={`dui-composer__mic${dictation.listening ? ' dui-composer__mic--on' : ''}`}
              data-test-id={testId ? `${testId}-mic` : undefined}
              data-busy={dictation.busy || undefined}
              aria-pressed={dictation.listening}
              aria-label={micLabel}
              data-tooltip={dictation.listening ? words.stop : words.dictate}
              disabled={dictation.busy}
              onClick={dictation.toggle}>
        {dictation.busy ? <span className="dui-composer__spinner" /> : MicIcon}
        {roomy ? <span>{roomyText}</span> : null}
      </button>
    </>
  );
}

function composerRootClass(size: 'compact' | 'roomy', listening: boolean, className?: string): string {
  const listeningClass = listening ? ' dui-composer--listening' : '';
  const extra = className ? ` ${className}` : '';
  return `dui-composer dui-composer--${size}${listeningClass}${extra}`;
}

export const Composer = forwardRef<IComposerHandle, IComposerProps>(function Composer({
  value,
  onChange,
  placeholder,
  disabled,
  autoFocus,
  maxLength,
  size = 'compact',
  rows,
  maxHeight,
  onSubmit,
  transcribe = null,
  actions,
  labels,
  onDictating,
  testId,
  className,
}, ref): ReactElement {
  const words: IComposerLabels = { ...COMPOSER_LABELS, ...labels };
  const held = useRef(value);
  held.current = value;
  const current = useCallback(() => held.current, []);
  const dictation = useDictation({ onText: onChange, currentText: current, transcribe, words });
  const field = useRef<HTMLTextAreaElement>(null);
  const roomy = size === 'roomy';
  const ceiling = maxHeight ?? (roomy ? 320 : 168);

  useImperativeHandle(ref, () => ({
    finish: () => (dictation.listening || dictation.busy ? dictation.finish() : Promise.resolve(held.current)),
    focus: () => field.current?.focus(),
  }), [dictation]);

  const dictating = dictation.listening || dictation.busy;
  const told = useRef(dictating);
  useLayoutEffect(() => {
    if (told.current === dictating) return;
    told.current = dictating;
    onDictating?.(dictating);
  }, [dictating, onDictating]);

  useLayoutEffect(() => {
    const at = field.current;
    if (!at) return;
    at.style.height = 'auto';
    at.style.height = `${Math.min(at.scrollHeight, ceiling)}px`;
  }, [value, ceiling]);

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (onSubmit && event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      onSubmit();
    }
  }

  const placeholderNow = dictation.listening ? words.listening : dictation.busy ? words.writing : placeholder;
  return (
    <div className={composerRootClass(size, dictation.listening, className)}
         data-test-id={testId ? `${testId}-composer` : undefined}>
      <textarea ref={field}
                className="dui-composer__field"
                data-test-id={testId}
                value={value}
                rows={rows ?? (roomy ? 5 : 1)}
                maxLength={maxLength}
                placeholder={placeholderNow}
                disabled={disabled || dictation.busy}
                autoFocus={autoFocus}
                onChange={(e) => onChange(e.target.value)}
                onKeyDown={handleKeyDown} />
      <div className="dui-composer__bar">
        <span className="dui-composer__grow" />
        {dictation.supported && !disabled ? (
          <ComposerMicControls dictation={dictation}
                               words={words}
                               roomy={roomy}
                               testId={testId} />
        ) : null}
        {actions}
      </div>
      {dictation.problem ? (
        <div className="dui-composer__problem"
             role="alert">
          {dictation.problem}
        </div>
      ) : null}
    </div>
  );
});
