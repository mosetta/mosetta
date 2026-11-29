import { describe, expect, it } from 'vitest';
import {
  AudioTranscriber,
  ContentTranslator,
  DEFAULT_ANTHROPIC_TRANSLATION_MODEL,
  DEFAULT_OPENAI_TRANSCRIPTION_MODEL,
  DEFAULT_OPENAI_TRANSLATION_MODEL,
  DEFAULT_OPENROUTER_TRANSLATION_MODEL,
  DEFAULT_TRANSCRIPTION_MODEL,
  DEFAULT_TRANSLATION_MODEL,
  ModelCatalog,
  RECORDING_MAX,
  TranslationCodec,
  WorkersAiTranscriber,
  WorkersAiTranslator,
} from '../src/models';

const settingsFrom = (values: Record<string, string | null | undefined>) => (
  (name: string): Promise<string | null> => Promise.resolve(values[name] ?? null)
);

const urlOf = (input: RequestInfo | URL): string => (
  typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
);

const jsonBodyOf = (init?: RequestInit): Record<string, unknown> => (
  JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
);

describe('@mosetta/models standalone package (no Cloudflare)', () => {
  it('routes providers, checks key reachability, and calculates OpenAI/Anthropic costs', () => {
    expect(ModelCatalog.providerOf('gpt-6-luna')).toBe('openai');
    expect(ModelCatalog.providerOf('claude-sonnet-5')).toBe('anthropic');
    expect(ModelCatalog.providerOf('google/gemini-2.5-pro')).toBe('openrouter');
    expect(ModelCatalog.reachable({ openai: 'sk-test' }, 'gpt-6-luna')).toBe(true);
    expect(ModelCatalog.reachable({ openai: 'sk-test' }, 'claude-sonnet-5')).toBe(false);
    expect(ModelCatalog.openaiCost({ model: 'gpt-6-luna', input: 1_000_000, output: 1_000_000, cached: 500_000 })).toBeCloseTo(0.555, 6);
    expect(ModelCatalog.anthropicCost('claude-sonnet-5', { input_tokens: 1_000_000, output_tokens: 1_000_000 })).toBeCloseTo(12, 6);
  });

  it('transcribes audio via provider-neutral ITranscriber and optional pure-fetch REST adapter', async () => {
    expect(RECORDING_MAX).toBe(8 * 1024 * 1024);
    const seen: { url: string; model?: string }[] = [];
    const transcriber = AudioTranscriber.cloudflareWhisper({
      accountId: 'acc-1',
      token: 'tok-1',
      fetchImpl: (input) => {
        seen.push({ url: urlOf(input) });
        return Promise.resolve(Response.json({
          success: true,
          result: { text: '  hello   world  ', transcription_info: { language: 'en' } },
        }));
      },
    });
    const out = await transcriber.transcribe(new Uint8Array([1, 2, 3]).buffer);
    expect(out).toEqual({ text: 'hello world', language: 'en' });
    expect(seen[0].url).toBe(`https://api.cloudflare.com/client/v4/accounts/acc-1/ai/run/${DEFAULT_TRANSCRIPTION_MODEL}`);

    const direct = new WorkersAiTranscriber({ run: () => Promise.resolve({ text: 'ok' }) });
    expect(await direct.transcribe(new Uint8Array([4]).buffer)).toEqual({ text: 'ok', language: null });
  });

  it('transcribes audio via AudioTranscriber.openAi with multipart FormData, language parsing, and error handling', async () => {
    const requests: { url: string; headers: Headers; form: FormData }[] = [];
    const transcriber = AudioTranscriber.openAi({
      baseUrl: 'https://stt.example/v1/',
      apiKey: 'sk-stt',
      model: 'whisper-large',
      fetchImpl: (input, init) => {
        requests.push({
          url: urlOf(input),
          headers: new Headers(init?.headers),
          form: init?.body as FormData,
        });
        return Promise.resolve(Response.json({ text: '  Hello \n  from   Whisper  ', language: 'english' }));
      },
    });

    const out = await transcriber.transcribe(new Uint8Array([9, 8, 7]).buffer);
    expect(out).toEqual({ text: 'Hello from Whisper', language: 'english' });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://stt.example/v1/audio/transcriptions');
    expect(requests[0].headers.get('authorization')).toBe('Bearer sk-stt');
    expect(requests[0].form.get('model')).toBe('whisper-large');
    expect(requests[0].form.get('response_format')).toBe('verbose_json');
    const file = requests[0].form.get('file') as File;
    expect(file).toBeInstanceOf(Blob);
    expect(file.name).toBe('audio.webm');
    expect(file.type).toBe('audio/webm');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([9, 8, 7]));

    const noKey = AudioTranscriber.openAi({
      fetchImpl: (input, init) => {
        const headers = new Headers(init?.headers);
        const form = init?.body;
        expect(urlOf(input)).toBe('https://api.openai.com/v1/audio/transcriptions');
        expect(headers.get('authorization')).toBeNull();
        expect(form instanceof FormData ? form.get('model') : null).toBe(DEFAULT_OPENAI_TRANSCRIPTION_MODEL);
        return Promise.resolve(Response.json({ text: 'plain' }));
      },
    });
    expect(await noKey.transcribe(new Uint8Array([1]).buffer)).toEqual({ text: 'plain', language: null });

    const failing = AudioTranscriber.openAi({
      fetchImpl: () => Promise.resolve(new Response('rate limit exceeded', { status: 429 })),
    });
    await expect(failing.transcribe(new Uint8Array([1]).buffer)).rejects.toThrow('429 rate limit exceeded');
  });

  it('resolves AudioTranscriber.fromSettings in priority order: STT_API_URL > OPENAI_API_KEY > Cloudflare > null', async () => {
    const seenUrls: string[] = [];
    const seenModels: string[] = [];
    const fetchImpl: typeof fetch = (input, init) => {
      seenUrls.push(urlOf(input));
      if (init?.body instanceof FormData) {
        const model = init.body.get('model');
        seenModels.push(typeof model === 'string' ? model : '');
        return Promise.resolve(Response.json({ text: 'ok', language: 'en' }));
      }
      return Promise.resolve(Response.json({
        success: true,
        result: { text: 'cf', transcription_info: { language: 'ru' } },
      }));
    };

    const custom = await AudioTranscriber.fromSettings(settingsFrom({
      STT_API_URL: 'http://whisper.local:8000/v1',
      STT_API_KEY: 'local-key',
      STT_MODEL: 'faster-whisper-small',
      OPENAI_API_KEY: 'sk-openai',
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
    }), fetchImpl);
    expect(custom).not.toBeNull();
    await custom!.transcribe(new Uint8Array([1]).buffer);
    expect(seenUrls.at(-1)).toBe('http://whisper.local:8000/v1/audio/transcriptions');
    expect(seenModels.at(-1)).toBe('faster-whisper-small');

    const openai = await AudioTranscriber.fromSettings(settingsFrom({
      OPENAI_API_KEY: 'sk-openai',
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
    }), fetchImpl);
    expect(openai).not.toBeNull();
    await openai!.transcribe(new Uint8Array([1]).buffer);
    expect(seenUrls.at(-1)).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(seenModels.at(-1)).toBe(DEFAULT_OPENAI_TRANSCRIPTION_MODEL);

    const cf = await AudioTranscriber.fromSettings(settingsFrom({
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
      STT_MODEL: '@cf/openai/whisper-tiny-en',
    }), fetchImpl);
    expect(cf).not.toBeNull();
    expect(await cf!.transcribe(new Uint8Array([1]).buffer)).toEqual({ text: 'cf', language: 'ru' });
    expect(seenUrls.at(-1)).toBe('https://api.cloudflare.com/client/v4/accounts/cf-acc/ai/run/@cf/openai/whisper-tiny-en');

    expect(await AudioTranscriber.fromSettings(settingsFrom({ CLOUDFLARE_API_TOKEN: 'only-token' }), fetchImpl)).toBeNull();
    expect(await AudioTranscriber.fromSettings(settingsFrom({}), fetchImpl)).toBeNull();
  });

  it('builds translation prompts, parses answers, and extracts text from Workers AI, OpenAI, and Anthropic envelopes', () => {
    const prompt = TranslationCodec.buildPrompt({
      segments: [{ text: 'Hello **world**', role: 'heading · text' }, { text: 'Go' }],
      from: 'en',
      to: 'ru',
      context: { page: 'Landing', instructions: 'Keep brand names' },
    });
    expect(prompt.system).toContain('English to Russian');
    expect(JSON.parse(prompt.user)).toEqual({
      page: 'Landing',
      notes: 'Keep brand names',
      strings: [{ role: 'heading · text', text: 'Hello **world**' }, { text: 'Go' }],
    });

    expect(TranslationCodec.extractText({ response: 'a' })).toBe('a');
    expect(TranslationCodec.extractText({ choices: [{ message: { content: 'b' } }] })).toBe('b');
    expect(TranslationCodec.extractText({ choices: [{ text: 'c' }] })).toBe('c');
    expect(TranslationCodec.extractText({ content: [{ type: 'thinking', text: 'skip' }, { type: 'text', text: '["d"]' }] })).toBe('["d"]');
    expect(TranslationCodec.extractText({ result: { response: 'e' } })).toBe('e');
    expect(() => TranslationCodec.extractText({ weird: 1 })).toThrow('{"weird":1}');

    expect(TranslationCodec.parseAnswer('```json\n["Привет", "Вперёд"]\n```', 2)).toEqual(['Привет', 'Вперёд']);
    expect(TranslationCodec.parseAnswer('[{"role":"text","text":"Hola"}]', 1)).toEqual(['Hola']);
    expect(TranslationCodec.parseAnswer('[{"translation":"Bonjour"}]', 1)).toEqual(['Bonjour']);
    expect(() => TranslationCodec.parseAnswer('["a"]', 2)).toThrow('expected 2 strings');
    expect(() => TranslationCodec.parseAnswer('no array', 1)).toThrow('no JSON array');
    expect(() => TranslationCodec.parseAnswer('[{"role":"x"}]', 1)).toThrow('{"role":"x"}');
  });

  it('translates via WorkersAiTranslator, ContentTranslator.openAiCompatible, and ContentTranslator.anthropic', async () => {
    const aiCalls: { model: string; input: unknown }[] = [];
    const workers = new WorkersAiTranslator({
      run: (model, input) => {
        aiCalls.push({ model, input });
        return Promise.resolve({ response: '["Привет **мир**"]' });
      },
    });
    expect(await workers.translate([{ text: 'Hello **world**', role: 'heading' }], 'en', 'ru', {})).toEqual(['Привет **мир**']);
    expect(aiCalls[0].model).toBe(DEFAULT_TRANSLATION_MODEL);

    const openaiReqs: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const openai = ContentTranslator.openAiCompatible({
      baseUrl: 'https://llm.example/v1/',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      fetchImpl: (input, init) => {
        openaiReqs.push({
          url: urlOf(input),
          headers: new Headers(init?.headers),
          body: jsonBodyOf(init),
        });
        return Promise.resolve(Response.json({
          choices: [{ message: { content: '["Hola"]' } }],
        }));
      },
    });
    expect(await openai.translate([{ text: 'Hello' }], 'en', 'es', { page: 'Home' })).toEqual(['Hola']);
    expect(openaiReqs[0].url).toBe('https://llm.example/v1/chat/completions');
    expect(openaiReqs[0].headers.get('authorization')).toBe('Bearer sk-test');
    expect(openaiReqs[0].body.model).toBe('gpt-4o-mini');
    expect(openaiReqs[0].body.temperature).toBe(0.2);
    expect(openaiReqs[0].body.max_tokens).toBe(4096);

    const anthropicReqs: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const anthropic = ContentTranslator.anthropic({
      apiKey: 'sk-ant',
      baseUrl: 'https://anthropic.proxy/',
      fetchImpl: (input, init) => {
        anthropicReqs.push({
          url: urlOf(input),
          headers: new Headers(init?.headers),
          body: jsonBodyOf(init),
        });
        return Promise.resolve(Response.json({
          content: [{ type: 'text', text: '["Hallo"]' }],
        }));
      },
    });
    expect(await anthropic.translate([{ text: 'Hello' }], 'en', 'de', {})).toEqual(['Hallo']);
    expect(anthropicReqs[0].url).toBe('https://anthropic.proxy/v1/messages');
    expect(anthropicReqs[0].headers.get('x-api-key')).toBe('sk-ant');
    expect(anthropicReqs[0].headers.get('anthropic-version')).toBe('2023-06-01');
    expect(anthropicReqs[0].body.model).toBe(DEFAULT_ANTHROPIC_TRANSLATION_MODEL);
    expect(typeof anthropicReqs[0].body.system).toBe('string');

    const bad = ContentTranslator.openAiCompatible({
      fetchImpl: () => Promise.resolve(new Response('unauthorized', { status: 401 })),
    });
    await expect(bad.translate([{ text: 'Hi' }], 'en', 'fr', {})).rejects.toThrow('401');

    const badAnthropic = ContentTranslator.anthropic({
      apiKey: 'sk-ant',
      fetchImpl: () => Promise.resolve(new Response('overloaded', { status: 529 })),
    });
    await expect(badAnthropic.translate([{ text: 'Hi' }], 'en', 'fr', {})).rejects.toThrow('529');
  });

  it('resolves ContentTranslator.fromSettings in priority order: custom > OpenAI > Anthropic > OpenRouter > Cloudflare > null', async () => {
    const calls: { url: string; model?: string; auth?: string | null; xApiKey?: string | null }[] = [];
    const fetchImpl: typeof fetch = (input, init) => {
      const url = urlOf(input);
      const headers = new Headers(init?.headers);
      const body = jsonBodyOf(init) as { model?: string };
      calls.push({ url, model: body.model, auth: headers.get('authorization'), xApiKey: headers.get('x-api-key') });
      if (url.includes('/v1/messages')) {
        return Promise.resolve(Response.json({ content: [{ type: 'text', text: '["ok"]' }] }));
      }
      if (url.includes('/ai/run/')) {
        return Promise.resolve(Response.json({ success: true, result: { response: '["ok"]' } }));
      }
      return Promise.resolve(Response.json({ choices: [{ message: { content: '["ok"]' } }] }));
    };

    const t1 = await ContentTranslator.fromSettings(settingsFrom({
      TRANSLATION_API_URL: 'http://ollama.local:11434/v1',
      TRANSLATION_API_KEY: 'custom-key',
      TRANSLATION_MODEL: 'qwen2.5:14b',
      OPENAI_API_KEY: 'sk-openai',
      ANTHROPIC_API_KEY: 'sk-ant',
      OPENROUTER_API_KEY: 'sk-or',
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
    }), fetchImpl);
    await t1!.translate([{ text: 'Hi' }], 'en', 'es', {});
    expect(calls.at(-1)).toEqual({
      url: 'http://ollama.local:11434/v1/chat/completions',
      model: 'qwen2.5:14b',
      auth: 'Bearer custom-key',
      xApiKey: null,
    });

    const t2 = await ContentTranslator.fromSettings(settingsFrom({
      OPENAI_API_KEY: 'sk-openai',
      ANTHROPIC_API_KEY: 'sk-ant',
      OPENROUTER_API_KEY: 'sk-or',
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
    }), fetchImpl);
    await t2!.translate([{ text: 'Hi' }], 'en', 'es', {});
    expect(calls.at(-1)).toEqual({
      url: 'https://api.openai.com/v1/chat/completions',
      model: DEFAULT_OPENAI_TRANSLATION_MODEL,
      auth: 'Bearer sk-openai',
      xApiKey: null,
    });

    const t3 = await ContentTranslator.fromSettings(settingsFrom({
      ANTHROPIC_API_KEY: 'sk-ant',
      ANTHROPIC_BASE_URL: 'https://claude.proxy',
      OPENROUTER_API_KEY: 'sk-or',
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
    }), fetchImpl);
    await t3!.translate([{ text: 'Hi' }], 'en', 'es', {});
    expect(calls.at(-1)).toEqual({
      url: 'https://claude.proxy/v1/messages',
      model: DEFAULT_ANTHROPIC_TRANSLATION_MODEL,
      auth: null,
      xApiKey: 'sk-ant',
    });

    const t4 = await ContentTranslator.fromSettings(settingsFrom({
      OPENROUTER_API_KEY: 'sk-or',
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
    }), fetchImpl);
    await t4!.translate([{ text: 'Hi' }], 'en', 'es', {});
    expect(calls.at(-1)).toEqual({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      model: DEFAULT_OPENROUTER_TRANSLATION_MODEL,
      auth: 'Bearer sk-or',
      xApiKey: null,
    });

    const t5 = await ContentTranslator.fromSettings(settingsFrom({
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acc',
      TRANSLATION_MODEL: '@cf/meta/llama-3.1-8b-instruct',
    }), fetchImpl);
    await t5!.translate([{ text: 'Hi' }], 'en', 'es', {});
    expect(calls.at(-1)?.url).toBe('https://api.cloudflare.com/client/v4/accounts/cf-acc/ai/run/@cf/meta/llama-3.1-8b-instruct');
    expect(calls.at(-1)?.auth).toBe('Bearer cf-tok');

    expect(await ContentTranslator.fromSettings(settingsFrom({ CLOUDFLARE_ACCOUNT_ID: 'acc-only' }), fetchImpl)).toBeNull();
    expect(await ContentTranslator.fromSettings(settingsFrom({ OPENAI_API_KEY: '   ' }), fetchImpl)).toBeNull();
  });
});
