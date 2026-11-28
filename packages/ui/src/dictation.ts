// DICTATION into a text. Where something writes speech out (`transcribe` — a speech recognition model
// that hears the language by itself, behind an action or an address), the browser records what the
// person says and hands it over whole when they stop. Elsewhere the browser's own speech recognition
// (the Web Speech API) turns speech into text as it is said.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { Dictation } from './dictationCore';
import type { IDictation, IDictationController, IDictationState, IDictationWords, TTranscribe } from './dictationCore';
import { RecordedDictationController } from './recordedDictation';
import type { IMediaDevicesLike, IMediaRecorderLike, IMediaStreamLike } from './recordedDictation';
import { SpeechDictationController } from './speechDictation';
import type { IKeyValueStorage, TSpeechRecognitionCtor } from './speechDictation';

export { Dictation, RecordedDictationController, SpeechDictationController };
export type { IDictation, IDictationController, IDictationState, IDictationWords, TTranscribe };

export interface IDictationOptions {
  readonly onText: (text: string) => void;
  readonly currentText: () => string;
  readonly transcribe: TTranscribe | null;
  readonly words?: IDictationWords;
}

export const DICTATION_WORDS: IDictationWords = Dictation.DEFAULT_WORDS;

/** The longest dictation — it stops by itself then, and is written out. */
export const RECORDING_SECONDS_MAX = Dictation.RECORDING_SECONDS_MAX;

/** @deprecated Use `Dictation.languages(preferred)` instead. */
export function dictationLanguages(preferred: readonly string[]): string[] {
  return Dictation.languages(preferred);
}

/** @deprecated Use `Dictation.appendTranscript(text, said)` instead. */
export function withSaid(text: string, said: string): string {
  return Dictation.appendTranscript(text, said);
}

/** @deprecated Use `Dictation.createHttpTranscriber(path, fetchImpl)` instead. */
export function transcribeAt(path: string, fetchImpl: typeof fetch = fetch): TTranscribe {
  return Dictation.createHttpTranscriber(path, fetchImpl);
}

function browserRecognitionClass(): TSpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const host = window as unknown as {
    SpeechRecognition?: TSpeechRecognitionCtor;
    webkitSpeechRecognition?: TSpeechRecognitionCtor;
  };
  return host.SpeechRecognition ?? host.webkitSpeechRecognition ?? null;
}

function browserStorage(): IKeyValueStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    // safe: sandboxed frames may throw when reading window.localStorage
    return null;
  }
}

function browserMediaDevices(): IMediaDevicesLike | null {
  if (typeof window === 'undefined' || typeof window.MediaRecorder === 'undefined') return null;
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') return null;
  return navigator.mediaDevices;
}

function createBrowserRecorder(stream: IMediaStreamLike, mimeType?: string): IMediaRecorderLike {
  const options = mimeType ? { mimeType } : undefined;
  return new MediaRecorder(stream as unknown as MediaStream, options) as unknown as IMediaRecorderLike;
}

function canRecordInBrowser(transcribe: TTranscribe | null): boolean {
  return Boolean(transcribe && browserMediaDevices());
}

function createController(
  transcribe: TTranscribe | null,
  callbacks: {
    readonly onText: (text: string) => void;
    readonly currentText: () => string;
    readonly words: IDictationWords;
  },
): IDictationController {
  if (canRecordInBrowser(transcribe)) {
    return new RecordedDictationController({
      transcribe,
      onText: callbacks.onText,
      currentText: callbacks.currentText,
      words: callbacks.words,
      mediaDevices: browserMediaDevices(),
      createRecorder: createBrowserRecorder,
      isTypeSupported: (type) => MediaRecorder.isTypeSupported(type),
    });
  }
  const preferred = typeof navigator === 'undefined'
    ? []
    : (navigator.languages ?? [navigator.language]);
  return new SpeechDictationController({
    recognitionClass: browserRecognitionClass(),
    preferredLanguages: preferred,
    storage: browserStorage(),
    onText: callbacks.onText,
    currentText: callbacks.currentText,
    words: callbacks.words,
  });
}

/**
 * Dictation that writes into a text: `onText` gets the text with what was said added, `currentText`
 * reads it as it is. `transcribe` — what writes speech out; null — the browser does.
 */
export function useDictation(options: IDictationOptions): IDictation {
  const words = options.words ?? Dictation.DEFAULT_WORDS;
  const latest = useRef({ onText: options.onText, currentText: options.currentText, words });
  latest.current = { onText: options.onText, currentText: options.currentText, words };

  const controllerRef = useRef<{
    readonly transcribe: TTranscribe | null;
    readonly instance: IDictationController;
  } | null>(null);

  if (!controllerRef.current || controllerRef.current.transcribe !== options.transcribe) {
    const proxyWords: IDictationWords = {
      get noMic() {
        return latest.current.words.noMic;
      },
      micMissing: (why) => latest.current.words.micMissing(why),
      notWritten: (why) => latest.current.words.notWritten(why),
      stopped: (why) => latest.current.words.stopped(why),
    };
    controllerRef.current = {
      transcribe: options.transcribe,
      instance: createController(options.transcribe, {
        onText: (text) => latest.current.onText(text),
        currentText: () => latest.current.currentText(),
        words: proxyWords,
      }),
    };
  }

  const controller = controllerRef.current.instance;

  useEffect(() => () => controller.dispose(), [controller]);

  const state = useSyncExternalStore(
    (listener) => controller.subscribe(listener),
    () => controller.snapshot(),
    () => controller.snapshot(),
  );

  return {
    ...state,
    toggle: () => controller.toggle(),
    finish: () => controller.finish(),
    nextLang: () => controller.nextLang(),
  };
}
