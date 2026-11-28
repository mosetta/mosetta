import { Errors } from '@mosetta/core';
import { DictationError } from './errors';

/** What dictation says when it cannot — in the words of the page it is on. */
export interface IDictationWords {
  /** the microphone was refused */
  readonly noMic: string;
  /** there is no microphone to record with */
  readonly micMissing: (why: string) => string;
  /** what was said could not be written out */
  readonly notWritten: (why: string) => string;
  /** the browser's recognition stopped or could not start */
  readonly stopped: (why: string) => string;
}

/** Writes recorded speech out: the words said — the host's service of speech recognition. */
export type TTranscribe = (audio: Blob) => Promise<string>;

/** Immutable state snapshot emitted by a dictation controller. */
export interface IDictationState {
  readonly supported: boolean;
  readonly listening: boolean;
  /** what was said is being written out — the recording is over */
  readonly busy: boolean;
  /** how long the recording runs, in seconds — 0 where the words come as they are said */
  readonly seconds: number;
  /** the language to dictate in; null — the platform hears it by itself */
  readonly lang: string | null;
  readonly langs: readonly string[];
  /** a failure worth telling (no microphone allowed, …); null when all is well */
  readonly problem: string | null;
}

export interface IDictation extends IDictationState {
  toggle(): void;
  /** dictation ended and its words written in — the text as it then is */
  finish(): Promise<string>;
  nextLang(): void;
}

export interface IDictationController {
  snapshot(): IDictationState;
  subscribe(listener: () => void): () => void;
  toggle(): void;
  finish(): Promise<string>;
  nextLang(): void;
  dispose(): void;
}

interface ITranscribeResponseBody {
  readonly text?: unknown;
  readonly error?: { readonly message?: string };
}

/**
 * Pure dictation utilities and HTTP speech-service adapter.
 */
export class Dictation {
  static readonly DEFAULT_WORDS: IDictationWords = {
    noMic: 'the microphone is not allowed for this site',
    micMissing: (why) => `no microphone: ${why}`,
    notWritten: (why) => `the speech could not be written out: ${why}`,
    stopped: (why) => `dictation stopped: ${why}`,
  };

  /** The longest dictation — it stops by itself then, and is written out. */
  static readonly RECORDING_SECONDS_MAX = 300;

  /** The languages offered: the browser's own, one per primary language, as it orders them. */
  static languages(preferred: readonly string[]): string[] {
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

  /** Appends transcribed speech after existing text, collapsing trailing whitespace on the prefix. */
  static appendTranscript(text: string, said: string): string {
    const base = text.replace(/\s+$/, '');
    return base && said ? `${base} ${said}` : base || said;
  }

  /** Formats a recording's elapsed duration as a clock: `0:07`, `1:42`. */
  static formatClock(seconds: number): string {
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }

  /** Builds a transcriber that posts raw audio to `path` and expects `{ text: string }` back. */
  static createHttpTranscriber(path: string, fetchImpl: typeof fetch = fetch): TTranscribe {
    return async (audio: Blob): Promise<string> => {
      let response: Response;
      try {
        response = await fetchImpl(path, {
          method: 'POST',
          headers: { 'content-type': audio.type || 'audio/webm' },
          body: audio,
        });
      } catch (caught) {
        const error = Errors.toError(caught);
        throw new DictationError({ message: error.message, parentError: error });
      }
      const body = (await response.json().catch(() => null)) as ITranscribeResponseBody | null;
      if (!response.ok || typeof body?.text !== 'string') {
        throw new DictationError({
          message: body?.error?.message ?? `the service answered ${response.status}`,
          status: response.status,
        });
      }
      return body.text;
    };
  }
}
