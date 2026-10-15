// DICTATION into the assistant: the browser's own speech recognition (the Web Speech API) turns
// what the person says into text as they say it — on the device where the browser has the
// language (Chrome's `processLocally`; a language it can fetch is fetched in the background for the
// next time), through the browser's own service otherwise. No audio passes through the platform.
// The language is the person's choice among the ones their browser names, remembered.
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
  onaudiostart: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type TRecognitionClass = (new () => ISpeechRecognition) & {
  /** Chrome: whether the language can be recognized on the device (`available`), or fetched for it (`downloadable`) */
  available?: (options: { langs: string[]; processLocally: boolean }) => Promise<string>;
  install?: (options: { langs: string[]; processLocally: boolean }) => Promise<boolean>;
};

/** whether this language is recognized on the device now; one that can be fetched starts fetching for next time */
async function onDevice(Recognition: TRecognitionClass, lang: string): Promise<boolean> {
  if (!Recognition.available) return false;
  try {
    const state = await Recognition.available({ langs: [lang], processLocally: true });
    if (state === 'available') return true;
    if (state === 'downloadable' && Recognition.install) void Recognition.install({ langs: [lang], processLocally: true }).catch(() => false);
  } catch { /* the browser cannot say — its service then */ }
  return false;
}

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
  // the recognition running (or starting): one at a time, whatever the clicks
  const recognition = useRef<ISpeechRecognition | null>(null);
  const starting = useRef(false);
  // a language to go on in once the recognition running has ended (the person switched mid-way)
  const restartIn = useRef<string | null>(null);

  const start = useCallback(async (inLang: string): Promise<void> => {
    if (!Recognition || recognition.current || starting.current) return;
    starting.current = true;
    const base = currentText().replace(/\s+$/, '');
    setProblem(null);
    const run = (local: boolean): void => {
      const heard = new Recognition();
      heard.lang = inLang;
      heard.continuous = true;
      heard.interimResults = true;
      if (local) heard.processLocally = true;
      let finals = '';
      let retry = false;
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
      heard.onaudiostart = () => setListening(true);
      heard.onerror = (event) => {
        // the device could not after all: the browser's service takes over at once
        if (local && (event.error === 'language-not-supported' || event.error === 'service-not-allowed')) retry = true;
        else if (event.error === 'not-allowed') setProblem('the microphone is not allowed for this site');
        else if (event.error !== 'aborted' && event.error !== 'no-speech') setProblem(`dictation stopped: ${event.error}`);
      };
      heard.onend = () => {
        if (recognition.current !== heard) return;
        recognition.current = null;
        setListening(false);
        if (retry) run(false);
        else if (restartIn.current) {
          const next = restartIn.current;
          restartIn.current = null;
          void start(next);
        }
      };
      recognition.current = heard;
      try {
        heard.start();
      } catch (e) {
        recognition.current = null;
        setListening(false);
        setProblem(`dictation could not start: ${(e as Error).message}`);
      }
    };
    try {
      run(await onDevice(Recognition, inLang));
    } finally {
      starting.current = false;
    }
  }, [Recognition, currentText, onText]);

  /** the recognition running, ended — at once, and for sure: a browser that never says it ended does not keep the button stuck */
  const stop = useCallback((): void => {
    const running = recognition.current;
    if (!running) return;
    running.stop();
    setTimeout(() => {
      if (recognition.current !== running) return;
      running.abort();
      recognition.current = null;
      setListening(false);
    }, 1500);
  }, []);

  useEffect(() => () => recognition.current?.abort(), []);

  return {
    supported: Recognition !== null,
    listening,
    lang,
    langs,
    problem,
    toggle: () => {
      if (recognition.current) stop();
      else void start(lang);
    },
    nextLang: () => {
      const next = langs[(langs.indexOf(lang) + 1) % langs.length];
      setLang(next);
      try {
        window.localStorage.setItem(LANG_KEY, next);
      } catch { /* storage denied */ }
      // switched while dictating: the words from here on are heard in the new language
      if (recognition.current) {
        restartIn.current = next;
        recognition.current.abort();
      }
    },
  };
}
