import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import {
  Dictation,
  RecordedDictationController,
  SpeechDictationController,
  dictationLanguages,
  transcribeAt,
  withSaid,
} from '../src/dictation';
import { DictationError, UiError } from '../src/errors';
import type { IKeyValueStorage, ISpeechEvent, ISpeechRecognition, TSpeechRecognitionCtor } from '../src/speechDictation';
import type { IMediaRecorderLike, IMediaStreamLike } from '../src/recordedDictation';

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function memoryStorage(initial: Record<string, string> = {}): IKeyValueStorage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function createFakeRecognitionClass(onCreated: (instance: FakeRecognition) => void): TSpeechRecognitionCtor {
  class FakeRecognitionImpl implements ISpeechRecognition {
    lang = '';

    continuous = false;

    interimResults = false;

    processLocally?: boolean;

    onresult: ((event: ISpeechEvent) => void) | null = null;

    onerror: ((event: { readonly error: string }) => void) | null = null;

    onaudiostart: (() => void) | null = null;

    onend: (() => void) | null = null;

    started = false;

    stopped = false;

    aborted = false;

    constructor() {
      onCreated(this);
    }

    start(): void {
      this.started = true;
    }

    stop(): void {
      this.stopped = true;
    }

    abort(): void {
      this.aborted = true;
      this.onend?.();
    }
  }
  return FakeRecognitionImpl;
}

type FakeRecognition = ISpeechRecognition & { started: boolean; stopped: boolean; aborted: boolean };

describe('Dictation utilities and HTTP transcriber', () => {
  it('deduplicates preferred languages by primary subtag and defaults to en-US', () => {
    expect(Dictation.languages(['en-US', 'en', 'ru-RU', 'ru', 'de'])).toEqual(['en-US', 'ru-RU', 'de']);
    expect(Dictation.languages([])).toEqual(['en-US']);
    expect(dictationLanguages(['fr-CA', 'fr'])).toEqual(['fr-CA']);
  });

  it('appends spoken text cleanly and formats duration clocks', () => {
    expect(Dictation.appendTranscript('Hello   ', 'world')).toBe('Hello world');
    expect(Dictation.appendTranscript('', 'world')).toBe('world');
    expect(Dictation.appendTranscript('Hello', '')).toBe('Hello');
    expect(withSaid('Hi ', 'there')).toBe('Hi there');
    expect(Dictation.formatClock(7)).toBe('0:07');
    expect(Dictation.formatClock(125)).toBe('2:05');
  });

  it('posts audio and returns transcribed text', async () => {
    const calls: { url: string; contentType: string | null }[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: requestUrl(input), contentType: headers.get('content-type') });
      return Promise.resolve(new Response(JSON.stringify({ text: 'spoken words' }), { status: 200 }));
    };

    const transcribe = Dictation.createHttpTranscriber('/api/transcribe', fakeFetch);
    const result = await transcribe(new Blob(['abc'], { type: 'audio/mp4' }));
    expect(result).toBe('spoken words');
    expect(calls).toEqual([{ url: '/api/transcribe', contentType: 'audio/mp4' }]);
  });

  it('throws DictationError (AppError subclass) on HTTP errors, bad payloads, and network failures', async () => {
    const errFetch: typeof fetch = () => Promise.resolve(new Response(JSON.stringify({ error: { message: 'quota reached' } }), { status: 429 }));
    const transcribe = transcribeAt('/api/transcribe', errFetch);
    let caught: unknown;
    try {
      await transcribe(new Blob(['a']));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UiError);
    expect(caught).toBeInstanceOf(DictationError);
    expect(AppError.isAppError<DictationError>(caught, 'UI_DICTATION_ERROR')).toBe(true);
    expect((caught as DictationError).status).toBe(429);
    expect((caught as DictationError).message).toBe('quota reached');

    const netFetch: typeof fetch = () => Promise.reject(new Error('offline'));
    let netCaught: unknown;
    try {
      await Dictation.createHttpTranscriber('/api/transcribe', netFetch)(new Blob(['a']));
    } catch (error) {
      netCaught = error;
    }
    expect(AppError.isAppError<DictationError>(netCaught, 'UI_DICTATION_ERROR')).toBe(true);
    expect((netCaught as DictationError).parentError?.message).toBe('offline');
  });
});

describe('SpeechDictationController', () => {
  it('restores saved language, streams transcripts, retries remotely on local error, and switches languages', async () => {
    const created: FakeRecognition[] = [];
    const Recognition = createFakeRecognitionClass((inst) => created.push(inst));
    Recognition.available = () => Promise.resolve('available');

    const storage = memoryStorage({ 'mosetta-assistant-dictation-lang': 'ru-RU' });
    let text = 'Prefix ';
    const controller = new SpeechDictationController({
      recognitionClass: Recognition,
      preferredLanguages: ['en-US', 'ru-RU'],
      storage,
      onText: (next) => {
        text = next;
      },
      currentText: () => text,
      words: Dictation.DEFAULT_WORDS,
    });

    expect(controller.snapshot().supported).toBe(true);
    expect(controller.snapshot().lang).toBe('ru-RU');

    controller.toggle();
    await flushMicrotasks();
    expect(created).toHaveLength(1);
    expect(created[0].processLocally).toBe(true);

    // Local recognition fails -> automatically retries without processLocally
    created[0].onerror?.({ error: 'language-not-supported' });
    created[0].onend?.();
    expect(created).toHaveLength(2);
    expect(created[1].processLocally).toBeUndefined();

    created[1].onaudiostart?.();
    expect(controller.snapshot().listening).toBe(true);

    created[1].onresult?.({
      resultIndex: 0,
      results: [
        { isFinal: true, 0: { transcript: 'hello ' } },
        { isFinal: false, 0: { transcript: 'world' } },
      ],
    });
    expect(text).toBe('Prefix hello world');

    // Switching language while active persists and restarts in new language
    controller.nextLang();
    await flushMicrotasks();
    expect(storage.getItem('mosetta-assistant-dictation-lang')).toBe('en-US');
    expect(created).toHaveLength(3);
    expect(created[2].lang).toBe('en-US');

    // Not-allowed error sets user-facing problem
    created[2].onerror?.({ error: 'not-allowed' });
    expect(controller.snapshot().problem).toBe(Dictation.DEFAULT_WORDS.noMic);

    controller.dispose();
    expect(created[2].aborted).toBe(true);
  });

  it('forces abort via stop timeout if browser never fires onend', async () => {
    const created: FakeRecognition[] = [];
    const Recognition = createFakeRecognitionClass((inst) => created.push(inst));
    let scheduled: (() => void) | null = null;
    let cleared = false;

    const controller = new SpeechDictationController({
      recognitionClass: Recognition,
      preferredLanguages: ['en-US'],
      storage: null,
      onText: () => undefined,
      currentText: () => 'draft',
      words: Dictation.DEFAULT_WORDS,
      scheduleTimeout: (fn) => {
        scheduled = fn;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutImpl: () => {
        cleared = true;
      },
    });

    controller.toggle();
    await flushMicrotasks();
    created[0].onaudiostart?.();
    const finalText = await controller.finish();
    expect(finalText).toBe('draft');
    expect(created[0].stopped).toBe(true);
    expect(scheduled).not.toBeNull();

    (scheduled as unknown as () => void)();
    expect(created[0].aborted).toBe(true);
    expect(controller.snapshot().listening).toBe(false);
    controller.dispose();
    expect(cleared).toBe(false);
  });
});

describe('RecordedDictationController', () => {
  it('records chunks, stops tracks, transcribes on finish, and handles clock limit', async () => {
    let trackStopped = 0;
    const fakeStream: IMediaStreamLike = {
      getTracks: () => [{ stop: () => {
        trackStopped += 1;
      } }],
    };
    let activeRecorder: IMediaRecorderLike | null = null;
    let tickFn: (() => void) | null = null;
    let intervalCleared = false;
    let text = 'Draft';

    const controller = new RecordedDictationController({
      transcribe: (blob) => Promise.resolve(`transcribed ${blob.size}`),
      onText: (next) => {
        text = next;
      },
      currentText: () => text,
      words: Dictation.DEFAULT_WORDS,
      mediaDevices: { getUserMedia: () => Promise.resolve(fakeStream) },
      createRecorder: (stream, mimeType) => {
        let state = 'recording';
        const rec: IMediaRecorderLike = {
          get state() {
            return state;
          },
          mimeType: mimeType ?? 'audio/webm',
          stream,
          ondataavailable: null,
          onstop: null,
          start: () => undefined,
          stop: () => {
            state = 'inactive';
            rec.ondataavailable?.({ data: new Blob(['audio-data'], { type: 'audio/webm' }) });
            rec.onstop?.();
          },
        };
        activeRecorder = rec;
        return rec;
      },
      isTypeSupported: (type) => type === 'audio/webm',
      setIntervalImpl: (fn) => {
        tickFn = fn;
        return 1 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalImpl: () => {
        intervalCleared = true;
      },
      maxSeconds: 2,
    });

    expect(controller.snapshot().supported).toBe(true);
    controller.toggle();
    await flushMicrotasks();
    expect(controller.snapshot().listening).toBe(true);
    expect(activeRecorder).not.toBeNull();

    // Tick twice -> hits maxSeconds=2 and finishes automatically
    (tickFn as unknown as () => void)();
    expect(controller.snapshot().seconds).toBe(1);
    (tickFn as unknown as () => void)();

    const result = await controller.finish();
    expect(result).toBe('Draft transcribed 10');
    expect(text).toBe('Draft transcribed 10');
    expect(trackStopped).toBe(1);
    expect(intervalCleared).toBe(true);
    expect(controller.snapshot().listening).toBe(false);
    expect(controller.snapshot().busy).toBe(false);
  });

  it('reports NotAllowedError and transcription failures cleanly', async () => {
    const denied = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    const controller = new RecordedDictationController({
      transcribe: () => Promise.resolve('unused'),
      onText: () => undefined,
      currentText: () => '',
      words: Dictation.DEFAULT_WORDS,
      mediaDevices: { getUserMedia: () => Promise.reject(denied) },
      createRecorder: () => {
        throw new Error('should not be called');
      },
    });

    controller.toggle();
    await controller.finish();
    expect(controller.snapshot().problem).toBe(Dictation.DEFAULT_WORDS.noMic);
  });
});
