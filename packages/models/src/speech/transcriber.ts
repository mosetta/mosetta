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

export const DEFAULT_TRANSCRIPTION_MODEL = '@cf/openai/whisper-large-v3-turbo';

const CF_API = 'https://api.cloudflare.com/client/v4/accounts';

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
