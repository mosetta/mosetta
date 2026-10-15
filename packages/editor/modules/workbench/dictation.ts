// DICTATION into the assistant: the browser's own speech recognition (the Web Speech API) turns
// what the person says into text as they say it — on the device where the browser can (Chrome's
// `processLocally`), through the browser's own service otherwise. No audio passes through the
// platform. The language is the person's choice among the ones their browser names, remembered.
import { useCallback, useEffect, useRef, useState } from 'react';

interface ISpeechResult {
  readonly isFinal: boolean;
  readonly 0: { readonly transcript: string };
}

interface ISpeechEvent {
  readonly resultIndex: number;
  readonly results: ArrayLike<ISpeechResult>;
}

interface ISpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  processLocally?: boolean;
  onresult: ((event: ISpeechEvent) => void) | null;
  onerror: ((event: { readonly error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

type TRecognitionClass = new () => ISpeechRecognition;

const recognitionClass = (): TRecognitionClass | null => {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: TRecognitionClass; webkitSpeechRecognition?: TRecognitionClass };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

const LANG_KEY = 'mosetta-assistant-dictation-lang';

/** the languages offered: the browser's own, one per primary language, as it orders them */
export function dictationLanguages(preferred: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of preferred) {
    const primary = tag.split('-')[0].toLowerCase();
    if (!primary || seen.has(primary)) continue;
    seen.add(primary);
    out.push(tag.includes('-') ? tag : primary);
  }
  return out.length ? out : ['en-US'];
}

export interface IDictation {
  readonly supported: boolean;
  readonly listening: boolean;
  readonly lang: string;
  readonly langs: readonly string[];
  /** a failure worth telling (no microphone allowed, …); null when all is well */
  readonly problem: string | null;
  toggle(): void;
  nextLang(): void;
}

/**
 * Dictation that writes into a text: `base` is what was typed before it began, `onText` gets
 * that text followed by what has been said so far (the words still being heard included).
 */
export function useDictation(onText: (text: string) => void, currentText: () => string): IDictation {
  const Recognition = recognitionClass();
  const langs = dictationLanguages(typeof navigator === 'undefined' ? [] : navigator.languages ?? [navigator.language]);
  const [lang, setLang] = useState<string>(() => {
    try {
      const held = window.localStorage.getItem(LANG_KEY);
      if (held && langs.includes(held)) return held;
    } catch { /* storage denied */ }
    return langs[0];
  });
  const [listening, setListening] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const recognition = useRef<ISpeechRecognition | null>(null);
  const local = useRef(true);

  const stop = useCallback((): void => {
    recognition.current?.stop();
  }, []);

  const start = useCallback((): void => {
    if (!Recognition) return;
    const base = currentText().replace(/\s+$/, '');
    const heard = new Recognition();
    heard.lang = lang;
    heard.continuous = true;
    heard.interimResults = true;
    // on the device where the browser offers it — the first failure of that falls back once
    if ('processLocally' in heard && local.current) heard.processLocally = true;
    let finals = '';
    heard.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) finals += result[0].transcript;
        else interim += result[0].transcript;
      }
      const said = `${finals}${interim}`.trim();
      onText(base && said ? `${base} ${said}` : base || said);
    };
    heard.onerror = (event) => {
      if (local.current && (event.error === 'language-not-supported' || event.error === 'service-not-allowed')) {
        local.current = false;
        setProblem('on-device recognition is not available here — the next try uses the browser\'s service');
        return;
      }
      if (event.error === 'not-allowed') setProblem('the microphone is not allowed for this site');
      else if (event.error !== 'aborted' && event.error !== 'no-speech') setProblem(`dictation stopped: ${event.error}`);
    };
    heard.onend = () => {
      setListening(false);
      recognition.current = null;
    };
    setProblem(null);
    recognition.current = heard;
    heard.start();
    setListening(true);
  }, [Recognition, currentText, lang, onText]);

  useEffect(() => () => recognition.current?.stop(), []);

  return {
    supported: Recognition !== null,
    listening,
    lang,
    langs,
    problem,
    toggle: () => (listening ? stop() : start()),
    nextLang: () => {
      const next = langs[(langs.indexOf(lang) + 1) % langs.length];
      setLang(next);
      try {
        window.localStorage.setItem(LANG_KEY, next);
      } catch { /* storage denied */ }
    },
  };
}
