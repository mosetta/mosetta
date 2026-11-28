import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import {
  AnthropicTranslator,
  AudioTranscriber,
  ContentTranslator,
  ModelConfigError,
  OpenAiCompatibleTranslator,
  OpenAiTranscriber,
  RECORDING_MAX,
  TranscriptionError,
  TranslationCodec,
  TranslationError,
  WorkersAiTranscriber,
  WorkersAiTranslator,
} from '../src/models';
import type { ITranslateSegment, ITranslator } from '../src/models';

describe('TranslationCodec', () => {
  it('builds prompts for unknown language codes and optional context fields', () => {
    const prompt = TranslationCodec.buildPrompt({
      segments: [{ text: 'Plain' }],
      from: 'pt-BR',
      to: 'sv',
      context: {},
    });
    expect(prompt.system).toContain('pt-BR to sv');
    expect(JSON.parse(prompt.user)).toEqual({ strings: [{ text: 'Plain' }] });
  });

  it('extracts nested envelopes and rejects empty or circular responses with TranslationError', () => {
    expect(TranslationCodec.extractText({ output: { choices: [{ text: '["ok"]' }] } })).toBe('["ok"]');
    expect(TranslationCodec.extractText({ response: { result: { response: '["deep"]' } } })).toBe('["deep"]');

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    try {
      TranslationCodec.extractText(circular);
      expect.unreachable('should throw TranslationError');
    } catch (caught) {
      expect(caught).toBeInstanceOf(TranslationError);
      expect(AppError.isAppError<TranslationError>(caught, 'TRANSLATION_EMPTY_RESPONSE')).toBe(true);
    }

    expect(() => TranslationCodec.extractText(null)).toThrow(TranslationError);
    expect(() => TranslationCodec.extractText({ content: [{ type: 'thinking', text: 'only thinking' }] }))
      .toThrow(TranslationError);
  });

  it('wraps JSON syntax errors and mismatched counts in TranslationError', () => {
    try {
      TranslationCodec.parseAnswer('prefix [not valid json] suffix', 1);
      expect.unreachable('should throw TranslationError');
    } catch (caught) {
      expect(caught).toBeInstanceOf(TranslationError);
      expect((caught as TranslationError).code).toBe('TRANSLATION_INVALID_RESPONSE');
      expect((caught as TranslationError).parentError).toBeInstanceOf(SyntaxError);
    }

    expect(() => TranslationCodec.parseAnswer('no brackets', 1)).toThrow(TranslationError);
    expect(() => TranslationCodec.parseAnswer('["only one"]', 2)).toThrow(TranslationError);
    expect(() => TranslationCodec.parseAnswer('[123]', 1)).toThrow(TranslationError);
    expect(TranslationCodec.parseAnswer('[]', 0)).toEqual([]);
  });
});

describe('ContentTranslator chunking and error handling', () => {
  it('short-circuits empty segment lists without invoking the backend', async () => {
    let calls = 0;
    const backend: ITranslator = {
      translate: () => {
        calls += 1;
        return Promise.resolve([]);
      },
    };
    const translator = new ContentTranslator(backend, { maxSegments: 2, maxChars: 10 });
    expect(await translator.translate([], 'en', 'es', {})).toEqual([]);
    expect(calls).toBe(0);

    const directWorkers = new WorkersAiTranslator({
      run: () => {
        calls += 1;
        return Promise.resolve({ response: '[]' });
      },
    });
    expect(await directWorkers.translate([], 'en', 'es', {})).toEqual([]);
    expect(calls).toBe(0);
  });

  it('splits segments deterministically by maxSegments and maxChars while preserving order', async () => {
    const batches: (readonly ITranslateSegment[])[] = [];
    const backend: ITranslator = {
      translate: (segments) => {
        batches.push(segments);
        return Promise.resolve(segments.map((seg) => `es:${seg.text}`));
      },
    };

    const byCount = new ContentTranslator(backend, { maxSegments: 2 });
    const segments: ITranslateSegment[] = [
      { text: 'one' },
      { text: 'two' },
      { text: 'three' },
      { text: 'four' },
      { text: 'five' },
    ];
    expect(await byCount.translate(segments, 'en', 'es', { page: 'Home' })).toEqual([
      'es:one',
      'es:two',
      'es:three',
      'es:four',
      'es:five',
    ]);
    expect(batches.map((batch) => batch.map((s) => s.text))).toEqual([
      ['one', 'two'],
      ['three', 'four'],
      ['five'],
    ]);

    const charBatches: (readonly ITranslateSegment[])[] = [];
    const byChars = new ContentTranslator({
      translate: (chunk) => {
        charBatches.push(chunk);
        return Promise.resolve(chunk.map((seg) => seg.text.toUpperCase()));
      },
    }, { maxChars: 6 });

    const mixed: ITranslateSegment[] = [
      { text: 'abc' },
      { text: 'def' },
      { text: 'oversized-segment' },
      { text: 'xy' },
    ];
    expect(await byChars.translateRequest({ segments: mixed, from: 'en', to: 'de', context: {} })).toEqual([
      'ABC',
      'DEF',
      'OVERSIZED-SEGMENT',
      'XY',
    ]);
    expect(charBatches.map((batch) => batch.map((s) => s.text))).toEqual([
      ['abc', 'def'],
      ['oversized-segment'],
      ['xy'],
    ]);
  });

  it('validates chunking limits with ModelConfigError and propagates backend TranslationError', async () => {
    const noop: ITranslator = { translate: () => Promise.resolve([]) };
    expect(() => new ContentTranslator(noop, { maxSegments: 0 })).toThrow(ModelConfigError);
    expect(() => new ContentTranslator(noop, { maxChars: -5 })).toThrow(ModelConfigError);
    expect(() => new ContentTranslator(noop, { maxSegments: 1.5 })).toThrow(ModelConfigError);

    let step = 0;
    const failing = new ContentTranslator({
      translate: (chunk) => {
        step += 1;
        if (step === 2) {
          return Promise.reject(TranslationError.providerRefused('gpt-4o-mini', 429, 'slow down'));
        }
        return Promise.resolve(chunk.map((s) => s.text));
      },
    }, { maxSegments: 1 });

    await expect(failing.translate([{ text: 'a' }, { text: 'b' }], 'en', 'fr', {}))
      .rejects.toMatchObject({
        code: 'TRANSLATION_PROVIDER_REFUSED',
        httpStatus: 429,
        retryable: true,
      });
  });

  it('raises TranslationError on HTTP refusals and non-JSON replies across adapters', async () => {
    const openaiBadJson = new OpenAiCompatibleTranslator({
      fetchImpl: () => Promise.resolve(new Response('not json', { status: 200 })),
    });
    await expect(openaiBadJson.translate([{ text: 'Hi' }], 'en', 'es', {})).rejects.toMatchObject({
      code: 'TRANSLATION_EMPTY_RESPONSE',
    });

    const openaiUnreadableErr = new OpenAiCompatibleTranslator({
      fetchImpl: () => Promise.resolve({
        ok: false,
        status: 502,
        text: () => Promise.reject(new Error('stream broken')),
      } as unknown as Response),
    });
    await expect(openaiUnreadableErr.translate([{ text: 'Hi' }], 'en', 'es', {})).rejects.toMatchObject({
      code: 'TRANSLATION_PROVIDER_REFUSED',
      httpStatus: 502,
      retryable: true,
    });

    const anthropicEmpty = new AnthropicTranslator({
      apiKey: 'sk-ant',
      fetchImpl: () => Promise.resolve(new Response('<html>oops</html>', { status: 200 })),
    });
    await expect(anthropicEmpty.translate([{ text: 'Hi' }], 'en', 'es', {})).rejects.toBeInstanceOf(TranslationError);
  });
});

describe('AudioTranscriber edge cases', () => {
  it('short-circuits empty audio buffers without calling upstream providers', async () => {
    let called = false;
    const workers = new WorkersAiTranscriber({
      run: () => {
        called = true;
        return Promise.resolve({ text: 'hallucination' });
      },
    });
    expect(await workers.transcribe(new ArrayBuffer(0))).toEqual({ text: '', language: null });

    const openai = new OpenAiTranscriber({
      fetchImpl: () => {
        called = true;
        return Promise.resolve(Response.json({ text: 'hallucination' }));
      },
    });
    expect(await openai.transcribe(new ArrayBuffer(0))).toEqual({ text: '', language: null });
    expect(called).toBe(false);
  });

  it('rejects recordings exceeding RECORDING_MAX with public 413 TranscriptionError', async () => {
    const oversized = new ArrayBuffer(RECORDING_MAX + 1);
    const workers = new WorkersAiTranscriber({ run: () => Promise.resolve({ text: 'never' }) });
    const openai = AudioTranscriber.openAi({ fetchImpl: () => Promise.resolve(Response.json({ text: 'never' })) });

    await expect(workers.transcribe(oversized)).rejects.toMatchObject({
      code: 'TRANSCRIPTION_TOO_LARGE',
      status: 413,
      exposure: 'public',
      retryable: false,
    });
    await expect(openai.transcribe(oversized)).rejects.toBeInstanceOf(TranscriptionError);
  });

  it('encodes multi-chunk audio (> 32 KiB) cleanly and handles invalid OpenAI JSON or blank language', async () => {
    const largeAudio = new Uint8Array(0x8000 + 17);
    largeAudio.fill(65);
    let capturedBase64 = '';
    const workers = new WorkersAiTranscriber({
      run: (_model, input) => {
        capturedBase64 = (input as { audio: string }).audio;
        return Promise.resolve({ text: '  chunked  ', transcription_info: { language: '   ' } });
      },
    });
    expect(await workers.transcribe(largeAudio.buffer)).toEqual({ text: 'chunked', language: null });
    expect(capturedBase64.length).toBeGreaterThan(40_000);

    const invalidJson = new OpenAiTranscriber({
      model: 'whisper-1',
      fetchImpl: () => Promise.resolve(new Response('not-json', { status: 200 })),
    });
    await expect(invalidJson.transcribe(new Uint8Array([1, 2]).buffer)).rejects.toMatchObject({
      code: 'TRANSCRIPTION_INVALID_RESPONSE',
      model: 'whisper-1',
      retryable: false,
    });

    const badReq = new OpenAiTranscriber({
      fetchImpl: () => Promise.resolve(new Response('invalid audio format', { status: 400 })),
    });
    await expect(badReq.transcribe(new Uint8Array([1]).buffer)).rejects.toMatchObject({
      code: 'TRANSCRIPTION_PROVIDER_REFUSED',
      httpStatus: 400,
      retryable: false,
    });
  });
});
