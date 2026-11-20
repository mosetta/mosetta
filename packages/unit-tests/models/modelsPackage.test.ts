import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRANSCRIPTION_MODEL,
  RECORDING_MAX,
  WorkersAiTranscriber,
  anthropicCost,
  cloudflareWhisperTranscriber,
  openaiCost,
  providerOf,
  reachable,
} from '../../models/src/models';

describe('@mosetta/models standalone package (no Cloudflare)', () => {
  it('routes providers, checks key reachability, and calculates OpenAI/Anthropic costs', () => {
    expect(providerOf('gpt-6-luna')).toBe('openai');
    expect(providerOf('claude-sonnet-5')).toBe('anthropic');
    expect(providerOf('google/gemini-2.5-pro')).toBe('openrouter');
    expect(reachable({ openai: 'sk-test' }, 'gpt-6-luna')).toBe(true);
    expect(reachable({ openai: 'sk-test' }, 'claude-sonnet-5')).toBe(false);
    expect(openaiCost('gpt-6-luna', 1_000_000, 1_000_000, 500_000)).toBeCloseTo(0.555, 6);
    expect(anthropicCost('claude-sonnet-5', { input_tokens: 1_000_000, output_tokens: 1_000_000 })).toBeCloseTo(12, 6);
  });

  it('transcribes audio via provider-neutral ITranscriber and optional pure-fetch REST adapter', async () => {
    expect(RECORDING_MAX).toBe(8 * 1024 * 1024);
    const seen: { url: string; model?: string }[] = [];
    const transcriber = cloudflareWhisperTranscriber({
      accountId: 'acc-1',
      token: 'tok-1',
      fetchImpl: (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        seen.push({ url });
        return Promise.resolve(Response.json({ success: true, result: { text: '  hello   world  ', transcription_info: { language: 'en' } } }));
      },
    });
    const out = await transcriber.transcribe(new Uint8Array([1, 2, 3]).buffer);
    expect(out).toEqual({ text: 'hello world', language: 'en' });
    expect(seen[0].url).toBe(`https://api.cloudflare.com/client/v4/accounts/acc-1/ai/run/${DEFAULT_TRANSCRIPTION_MODEL}`);

    const direct = new WorkersAiTranscriber({ run: () => Promise.resolve({ text: 'ok' }) });
    expect(await direct.transcribe(new Uint8Array([4]).buffer)).toEqual({ text: 'ok', language: null });
  });
});
