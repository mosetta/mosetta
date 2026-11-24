// SPEECH TO TEXT behind the provider-neutral ITranscriber port, plus optional adapters for
// Workers AI (binding or pure-fetch REST API). What a person said, recorded in the browser and
// sent whole when they stop, written out for the code that asks: the assistant (dictation in its
// workbench) or the cabinet's interview — each with its own key.

/** a recording larger than this is no dictation (half an hour of a browser's speech codec) */
export const RECORDING_MAX = 8 * 1024 * 1024;

export interface ITranscript {
  readonly text: string;
  /** the language the model heard; null when it does not say */
  readonly language: string | null;
}

/** Provider-neutral speech-to-text port (Whisper over REST, Workers AI, OpenAI Whisper, etc.). */
export interface ITranscriber {
  transcribe(audio: ArrayBuffer): Promise<ITranscript>;
}

/** Narrow AI runner interface matching Cloudflare Workers AI bindings and REST adapters. */
export interface IAiBinding {
  run(model: string, input: unknown): Promise<unknown>;
}

export interface ICloudflareAiRest {
  readonly accountId: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

export interface IOpenAiTranscriberOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly fetchImpl?: typeof fetch;
}

export const DEFAULT_TRANSCRIPTION_MODEL = '@cf/openai/whisper-large-v3-turbo';
export const DEFAULT_OPENAI_TRANSCRIPTION_MODEL = 'whisper-1';

const CF_API = 'https://api.cloudflare.com/client/v4/accounts';
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

function base64Of(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = '';
  for (let at = 0; at < view.length; at += 0x8000) binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** Optional pure-fetch adapter for Cloudflare Workers AI REST API (`IAiBinding` shape). */
export function aiOverRest(rest: ICloudflareAiRest): IAiBinding {
  const fetchImpl = rest.fetchImpl ?? fetch;
  return {
    run: async (model, input) => {
      // a model's name keeps its slashes: `@cf/openai/whisper-large-v3-turbo`
      const res = await fetchImpl(`${CF_API}/${encodeURIComponent(rest.accountId)}/ai/run/${model}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${rest.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      const body = await res.json().catch(() => null) as { success?: boolean; result?: unknown; errors?: { message?: string }[] } | null;
      if (!res.ok || !body?.success) {
        const said = body?.errors?.map((e) => e.message).filter(Boolean).join('; ') ?? '';
        throw new Error(`Workers AI refused ${model}: ${res.status}${said ? ` ${said.slice(0, 300)}` : ''}`);
      }
      return body.result;
    },
  };
}

export class WorkersAiTranscriber implements ITranscriber {
  constructor(private readonly ai: IAiBinding, private readonly model = DEFAULT_TRANSCRIPTION_MODEL) {}

  async transcribe(audio: ArrayBuffer): Promise<ITranscript> {
    // the pauses are cut out first: a model given silence makes words up
    const result = await this.ai.run(this.model, { audio: base64Of(audio), vad_filter: true }) as { text?: unknown; transcription_info?: { language?: unknown } } | null;
    const text = typeof result?.text === 'string' ? result.text.replace(/\s+/g, ' ').trim() : '';
    const language = result?.transcription_info?.language;
    return { text, language: typeof language === 'string' && language ? language : null };
  }
}

/** Convenience factory for a pure-fetch Cloudflare Whisper transcriber implementing `ITranscriber`. */
export function cloudflareWhisperTranscriber(rest: ICloudflareAiRest, model = DEFAULT_TRANSCRIPTION_MODEL): ITranscriber {
  return new WorkersAiTranscriber(aiOverRest(rest), model);
}

/** Pure-fetch OpenAI-compatible `/audio/transcriptions` transcriber (OpenAI Whisper, faster-whisper, Groq, etc.). */
export function openAiTranscriber(options: IOpenAiTranscriberOptions = {}): ITranscriber {
  const baseUrl = (options.baseUrl ?? DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '');
  const model = options.model ?? DEFAULT_OPENAI_TRANSCRIPTION_MODEL;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    transcribe: async (audio) => {
      const form = new FormData();
      form.append('file', new Blob([audio], { type: 'audio/webm' }), 'audio.webm');
      form.append('model', model);
      form.append('response_format', 'verbose_json');

      const headers: Record<string, string> = {};
      if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;

      const res = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers,
        body: form,
      });
      if (!res.ok) {
        const said = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
        throw new Error(`OpenAI transcription refused ${model}: ${res.status}${said ? ` ${said}` : ''}`);
      }
      const body = await res.json().catch(() => null) as { text?: unknown; language?: unknown } | null;
      if (!body || typeof body !== 'object') {
        throw new Error(`OpenAI transcription returned invalid JSON for ${model}`);
      }
      const text = typeof body.text === 'string' ? body.text.replace(/\s+/g, ' ').trim() : '';
      const language = typeof body.language === 'string' && body.language.trim() ? body.language.trim() : null;
      return { text, language };
    },
  };
}

async function readSetting(setting: (name: string) => Promise<string | null>, name: string): Promise<string | null> {
  const value = (await setting(name))?.trim();
  return value ? value : null;
}

/**
 * Resolve an `ITranscriber` from settings in deterministic priority order:
 * 1. `STT_API_URL` (+ optional `STT_API_KEY`, `STT_MODEL`)
 * 2. `OPENAI_API_KEY` (+ optional `STT_MODEL`)
 * 3. `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` (+ optional `STT_MODEL`)
 * 4. `null` when no speech-to-text provider is configured.
 */
export async function transcriberOfSettings(
  setting: (name: string) => Promise<string | null>,
  fetchImpl?: typeof fetch,
): Promise<ITranscriber | null> {
  const customUrl = await readSetting(setting, 'STT_API_URL');
  if (customUrl) {
    const [apiKey, model] = await Promise.all([
      readSetting(setting, 'STT_API_KEY'),
      readSetting(setting, 'STT_MODEL'),
    ]);
    return openAiTranscriber({
      baseUrl: customUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(model ? { model } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }

  const openaiKey = await readSetting(setting, 'OPENAI_API_KEY');
  if (openaiKey) {
    const model = await readSetting(setting, 'STT_MODEL');
    return openAiTranscriber({
      baseUrl: DEFAULT_OPENAI_BASE_URL,
      apiKey: openaiKey,
      ...(model ? { model } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }

  const [cfToken, cfAccountId] = await Promise.all([
    readSetting(setting, 'CLOUDFLARE_API_TOKEN'),
    readSetting(setting, 'CLOUDFLARE_ACCOUNT_ID'),
  ]);
  if (cfToken && cfAccountId) {
    const model = await readSetting(setting, 'STT_MODEL');
    return cloudflareWhisperTranscriber(
      { accountId: cfAccountId, token: cfToken, ...(fetchImpl ? { fetchImpl } : {}) },
      model ?? DEFAULT_TRANSCRIPTION_MODEL,
    );
  }

  return null;
}
