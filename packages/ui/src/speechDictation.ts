import { Errors } from '@mosetta/core';
import { Dictation } from './dictationCore';
import type { IDictationController, IDictationState, IDictationWords } from './dictationCore';

export interface ISpeechResult {
  readonly isFinal: boolean;
  readonly 0: { readonly transcript: string };
}

export interface ISpeechEvent {
  readonly resultIndex: number;
  readonly results: ArrayLike<ISpeechResult>;
}

export interface ISpeechRecognition {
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

export type TSpeechRecognitionCtor = (new () => ISpeechRecognition) & {
  /** Chrome: whether the language can be recognized on the device (`available`), or fetched (`downloadable`). */
  available?: (options: { langs: string[]; processLocally: boolean }) => Promise<string>;
  install?: (options: { langs: string[]; processLocally: boolean }) => Promise<boolean>;
};

export interface IKeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ISpeechDictationDeps {
  readonly recognitionClass: TSpeechRecognitionCtor | null;
  readonly preferredLanguages: readonly string[];
  readonly storage: IKeyValueStorage | null;
  readonly onText: (text: string) => void;
  readonly currentText: () => string;
  readonly words: IDictationWords;
  readonly scheduleTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutImpl?: (handle: ReturnType<typeof setTimeout>) => void;
}

const LANG_KEY = 'mosetta-assistant-dictation-lang';
const STOP_TIMEOUT_MS = 1500;

async function canProcessLocally(Recognition: TSpeechRecognitionCtor, lang: string): Promise<boolean> {
  if (!Recognition.available) return false;
  try {
    const state = await Recognition.available({ langs: [lang], processLocally: true });
    if (state === 'available') return true;
    if (state === 'downloadable' && Recognition.install) {
      void Recognition.install({ langs: [lang], processLocally: true }).catch(() => false);
    }
  } catch {
    // fallback: browser cannot report on-device availability; use its default speech service
  }
  return false;
}

function readInitialLang(storage: IKeyValueStorage | null, langs: readonly string[]): string {
  try {
    const held = storage?.getItem(LANG_KEY);
    if (held && langs.includes(held)) return held;
  } catch {
    // safe: storage access may be blocked in sandboxed frames; default to the first language
  }
  return langs[0];
}

/**
 * Browser Web Speech API dictation controller. Lives outside React so it can be driven and
 * unit-tested directly while React hooks subscribe via `useSyncExternalStore`.
 */
export class SpeechDictationController implements IDictationController {
  private readonly listeners = new Set<() => void>();

  private readonly langs: readonly string[];

  private readonly scheduleTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;

  private readonly clearTimeoutImpl: (handle: ReturnType<typeof setTimeout>) => void;

  private recognition: ISpeechRecognition | null = null;

  private stopTimer: ReturnType<typeof setTimeout> | null = null;

  private starting = false;

  private restartIn: string | null = null;

  private state: IDictationState;

  constructor(private readonly deps: ISpeechDictationDeps) {
    this.langs = Dictation.languages(deps.preferredLanguages);
    this.scheduleTimeout = deps.scheduleTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutImpl = deps.clearTimeoutImpl ?? ((handle) => clearTimeout(handle));
    this.state = {
      supported: deps.recognitionClass !== null,
      listening: false,
      busy: false,
      seconds: 0,
      lang: readInitialLang(deps.storage, this.langs),
      langs: this.langs,
      problem: null,
    };
  }

  snapshot(): IDictationState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  toggle(): void {
    if (this.recognition) this.stop();
    else if (this.state.lang) void this.start(this.state.lang);
  }

  finish(): Promise<string> {
    this.stop();
    return Promise.resolve(this.deps.currentText());
  }

  nextLang(): void {
    const current = this.state.lang ?? this.langs[0];
    const next = this.langs[(this.langs.indexOf(current) + 1) % this.langs.length];
    this.patchState({ lang: next });
    try {
      this.deps.storage?.setItem(LANG_KEY, next);
    } catch {
      // safe: storage writes may be blocked; keep the selected language in memory
    }
    if (this.recognition) {
      this.restartIn = next;
      this.recognition.abort();
    }
  }

  dispose(): void {
    this.clearStopTimer();
    this.restartIn = null;
    this.recognition?.abort();
    this.recognition = null;
  }

  private patchState(patch: Partial<IDictationState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private clearStopTimer(): void {
    if (this.stopTimer !== null) {
      this.clearTimeoutImpl(this.stopTimer);
      this.stopTimer = null;
    }
  }

  private async start(inLang: string): Promise<void> {
    const Recognition = this.deps.recognitionClass;
    if (!Recognition || this.recognition || this.starting) return;
    this.starting = true;
    const base = this.deps.currentText();
    this.patchState({ problem: null });
    try {
      const local = await canProcessLocally(Recognition, inLang);
      this.launch(Recognition, inLang, { base, local });
    } finally {
      this.starting = false;
    }
  }

  private launch(
    Recognition: TSpeechRecognitionCtor,
    inLang: string,
    session: { readonly base: string; readonly local: boolean },
  ): void {
    const heard = new Recognition();
    heard.lang = inLang;
    heard.continuous = true;
    heard.interimResults = true;
    if (session.local) heard.processLocally = true;
    let finals = '';
    let retryRemote = false;

    heard.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (result.isFinal) finals += result[0].transcript;
        else interim += result[0].transcript;
      }
      this.deps.onText(Dictation.appendTranscript(session.base, `${finals}${interim}`.trim()));
    };
    heard.onaudiostart = () => this.patchState({ listening: true });
    heard.onerror = (event) => {
      retryRemote = this.handleRecognitionError(event.error, session.local) || retryRemote;
    };
    heard.onend = () => {
      if (this.recognition !== heard) return;
      this.clearStopTimer();
      this.recognition = null;
      this.patchState({ listening: false });
      if (retryRemote) {
        this.launch(Recognition, inLang, { base: session.base, local: false });
      } else if (this.restartIn) {
        const next = this.restartIn;
        this.restartIn = null;
        void this.start(next);
      }
    };

    this.recognition = heard;
    try {
      heard.start();
    } catch (caught) {
      this.recognition = null;
      this.patchState({ listening: false, problem: this.deps.words.stopped(Errors.toError(caught).message) });
    }
  }

  private handleRecognitionError(code: string, local: boolean): boolean {
    if (local && (code === 'language-not-supported' || code === 'service-not-allowed')) return true;
    if (code === 'not-allowed') this.patchState({ problem: this.deps.words.noMic });
    else if (code !== 'aborted' && code !== 'no-speech') this.patchState({ problem: this.deps.words.stopped(code) });
    return false;
  }

  private stop(): void {
    const running = this.recognition;
    if (!running) return;
    running.stop();
    this.clearStopTimer();
    this.stopTimer = this.scheduleTimeout(() => {
      this.stopTimer = null;
      if (this.recognition !== running) return;
      running.abort();
      this.recognition = null;
      this.patchState({ listening: false });
    }, STOP_TIMEOUT_MS);
  }
}
