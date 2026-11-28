// Speech-to-text behind the provider-neutral ITranscriber port, with adapters for
// OpenAI-compatible `/audio/transcriptions` endpoints and Cloudflare Workers AI.

import { TranscriptionError } from '../errors';
import {
  DEFAULT_OPENAI_BASE_URL,
  ProviderHttp,
  WorkersAiRestClient,
  aiOverRest,
} from '../transport/providerHttp';
import type { IAiBinding, ICloudflareAiRest, TSettingReader } from '../transport/providerHttp';

export { aiOverRest, WorkersAiRestClient };
export type { IAiBinding, ICloudflareAiRest };

/** Maximum dictation recording size (8 MiB, roughly half an hour of browser speech codec). */
export const RECORDING_MAX = 8 * 1024 * 1024;

export const DEFAULT_TRANSCRIPTION_MODEL = '@cf/openai/whisper-large-v3-turbo';
export const DEFAULT_OPENAI_TRANSCRIPTION_MODEL = 'whisper-1';

export interface ITranscript {
  readonly text: string;
  /** The language the model heard; null when not reported. */
  readonly language: string | null;
}

/** Provider-neutral speech-to-text port (Whisper over REST, Workers AI, OpenAI Whisper, etc.). */
export interface ITranscriber {
  transcribe(audio: ArrayBuffer): Promise<ITranscript>;
}

export interface IOpenAiTranscriberOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly fetchImpl?: typeof fetch;
}

interface IWorkersAiWhisperResult {
  readonly text?: unknown;
  readonly transcription_info?: { readonly language?: unknown };
}

interface IOpenAiWhisperResult {
  readonly text?: unknown;
  readonly language?: unknown;
}

function encodeBase64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = '';
  for (let at = 0; at < view.length; at += 0x8000) {
    binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

function assertRecordingWithinLimit(audio: ArrayBuffer): void {
  if (audio.byteLength > RECORDING_MAX) {
    throw TranscriptionError.recordingTooLarge(audio.byteLength, RECORDING_MAX);
  }
}

function normalizeLanguage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Speech-to-text adapter backed by a Workers AI binding or REST client. */
export class WorkersAiTranscriber implements ITranscriber {
  constructor(
    private readonly ai: IAiBinding,
    private readonly model = DEFAULT_TRANSCRIPTION_MODEL,
  ) {}

  async transcribe(audio: ArrayBuffer): Promise<ITranscript> {
    assertRecordingWithinLimit(audio);
    if (audio.byteLength === 0) return { text: '', language: null };

    // Voice activity detection cuts pauses first so silence does not hallucinate words.
    const result = (await this.ai.run(this.model, {
      audio: encodeBase64(audio),
      vad_filter: true,
    })) as IWorkersAiWhisperResult | null;
    const text = typeof result?.text === 'string' ? ProviderHttp.normalizeWhitespace(result.text) : '';
    const language = normalizeLanguage(result?.transcription_info?.language);
    return { text, language };
  }
}

/** Pure-fetch OpenAI-compatible `/audio/transcriptions` adapter (OpenAI, faster-whisper, Groq, etc.). */
export class OpenAiTranscriber implements ITranscriber {
  private readonly baseUrl: string;

  private readonly apiKey?: string;

  private readonly model: string;

  private readonly fetchImpl: typeof fetch;

  constructor(options: IOpenAiTranscriberOptions = {}) {
    this.baseUrl = ProviderHttp.trimTrailingSlash(options.baseUrl ?? DEFAULT_OPENAI_BASE_URL);
    this.apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_OPENAI_TRANSCRIPTION_MODEL;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async transcribe(audio: ArrayBuffer): Promise<ITranscript> {
    assertRecordingWithinLimit(audio);
    if (audio.byteLength === 0) return { text: '', language: null };

    const form = new FormData();
    form.append('file', new Blob([audio], { type: 'audio/webm' }), 'audio.webm');
    form.append('model', this.model);
    form.append('response_format', 'verbose_json');

    const headers: Record<string, string> = {};
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const res = await this.fetchImpl(`${this.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers,
      body: form,
    });
    if (!res.ok) {
      const detail = await ProviderHttp.readErrorSnippet(res);
      throw TranscriptionError.providerRefused(this.model, res.status, detail);
    }

    const body = (await ProviderHttp.readJsonOrNull(res)) as IOpenAiWhisperResult | null;
    if (!body || typeof body !== 'object') {
      throw TranscriptionError.invalidJson(this.model);
    }

    const text = typeof body.text === 'string' ? ProviderHttp.normalizeWhitespace(body.text) : '';
    const language = normalizeLanguage(body.language);
    return { text, language };
  }
}

/** Factory and settings resolver for provider-neutral audio transcription. */
export class AudioTranscriber {
  static readonly RECORDING_MAX = RECORDING_MAX;

  static readonly DEFAULT_MODEL = DEFAULT_TRANSCRIPTION_MODEL;

  static readonly DEFAULT_OPENAI_MODEL = DEFAULT_OPENAI_TRANSCRIPTION_MODEL;

  static cloudflareWhisper(
    rest: ICloudflareAiRest,
    model = DEFAULT_TRANSCRIPTION_MODEL,
  ): ITranscriber {
    return new WorkersAiTranscriber(new WorkersAiRestClient(rest), model);
  }

  static openAi(options: IOpenAiTranscriberOptions = {}): ITranscriber {
    return new OpenAiTranscriber(options);
  }

  /**
   * Resolve an `ITranscriber` from settings in deterministic priority order:
   * 1. `STT_API_URL` (+ optional `STT_API_KEY`, `STT_MODEL`)
   * 2. `OPENAI_API_KEY` (+ optional `STT_MODEL`)
   * 3. `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` (+ optional `STT_MODEL`)
   * 4. `null` when no speech-to-text provider is configured.
   */
  static async fromSettings(
    setting: TSettingReader,
    fetchImpl?: typeof fetch,
  ): Promise<ITranscriber | null> {
    const customUrl = await ProviderHttp.readSetting(setting, 'STT_API_URL');
    if (customUrl) {
      const [apiKey, model] = await Promise.all([
        ProviderHttp.readSetting(setting, 'STT_API_KEY'),
        ProviderHttp.readSetting(setting, 'STT_MODEL'),
      ]);
      return AudioTranscriber.openAi({
        baseUrl: customUrl,
        ...(apiKey ? { apiKey } : {}),
        ...(model ? { model } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
      });
    }

    const openaiKey = await ProviderHttp.readSetting(setting, 'OPENAI_API_KEY');
    if (openaiKey) {
      const model = await ProviderHttp.readSetting(setting, 'STT_MODEL');
      return AudioTranscriber.openAi({
        baseUrl: DEFAULT_OPENAI_BASE_URL,
        apiKey: openaiKey,
        ...(model ? { model } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
      });
    }

    const [cfToken, cfAccountId] = await Promise.all([
      ProviderHttp.readSetting(setting, 'CLOUDFLARE_API_TOKEN'),
      ProviderHttp.readSetting(setting, 'CLOUDFLARE_ACCOUNT_ID'),
    ]);
    if (cfToken && cfAccountId) {
      const model = await ProviderHttp.readSetting(setting, 'STT_MODEL');
      return AudioTranscriber.cloudflareWhisper(
        { accountId: cfAccountId, token: cfToken, ...(fetchImpl ? { fetchImpl } : {}) },
        model ?? DEFAULT_TRANSCRIPTION_MODEL,
      );
    }

    return null;
  }
}

/** @deprecated Use `AudioTranscriber.cloudflareWhisper` instead. */
export function cloudflareWhisperTranscriber(
  rest: ICloudflareAiRest,
  model = DEFAULT_TRANSCRIPTION_MODEL,
): ITranscriber {
  return AudioTranscriber.cloudflareWhisper(rest, model);
}

/** @deprecated Use `AudioTranscriber.openAi` instead. */
export function openAiTranscriber(options: IOpenAiTranscriberOptions = {}): ITranscriber {
  return AudioTranscriber.openAi(options);
}

/** @deprecated Use `AudioTranscriber.fromSettings` instead. */
export async function transcriberOfSettings(
  setting: TSettingReader,
  fetchImpl?: typeof fetch,
): Promise<ITranscriber | null> {
  return AudioTranscriber.fromSettings(setting, fetchImpl);
}
