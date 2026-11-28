import { ModelProviderError } from '../errors';

export type TSettingReader = (name: string) => Promise<string | null>;

/** Narrow AI runner interface matching Cloudflare Workers AI bindings and REST adapters. */
export interface IAiBinding {
  run(model: string, input: unknown): Promise<unknown>;
}

export interface ICloudflareAiRest {
  readonly accountId: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

const CF_API = 'https://api.cloudflare.com/client/v4/accounts';

interface ICloudflareAiEnvelope {
  readonly success?: boolean;
  readonly result?: unknown;
  readonly errors?: readonly { readonly message?: string }[];
}

/** Shared HTTP, settings, and text helpers for provider adapters. */
export class ProviderHttp {
  static trimTrailingSlash(url: string): string {
    return url.replace(/\/+$/, '');
  }

  static normalizeWhitespace(value: string): string {
    return value.replace(/\s+/g, ' ').trim();
  }

  static async readSetting(setting: TSettingReader, name: string): Promise<string | null> {
    const value = (await setting(name))?.trim();
    return value ? value : null;
  }

  static async readErrorSnippet(res: Response, maxLength = 300): Promise<string> {
    try {
      const raw = await res.text();
      return ProviderHttp.normalizeWhitespace(raw).slice(0, maxLength);
    } catch {
      // fallback: unreadable error body still yields a structured status error
      return '';
    }
  }

  static async readJsonOrNull(res: Response): Promise<unknown> {
    try {
      return await res.json();
    } catch {
      // fallback: non-JSON response body is validated by the caller
      return null;
    }
  }
}

/** Pure-fetch Cloudflare Workers AI REST client implementing `IAiBinding`. */
export class WorkersAiRestClient implements IAiBinding {
  private readonly accountId: string;

  private readonly token: string;

  private readonly fetchImpl: typeof fetch;

  constructor(rest: ICloudflareAiRest) {
    this.accountId = rest.accountId;
    this.token = rest.token;
    this.fetchImpl = rest.fetchImpl ?? fetch;
  }

  async run(model: string, input: unknown): Promise<unknown> {
    // A model's name keeps its slashes: `@cf/openai/whisper-large-v3-turbo`.
    const url = `${CF_API}/${encodeURIComponent(this.accountId)}/ai/run/${model}`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(input),
    });
    const body = (await ProviderHttp.readJsonOrNull(res)) as ICloudflareAiEnvelope | null;
    if (!res.ok || !body?.success) {
      const detail = body?.errors?.map((entry) => entry.message).filter(Boolean).join('; ') ?? '';
      throw ModelProviderError.workersAiRefused(model, res.status, detail);
    }
    return body.result;
  }
}

/** @deprecated Use `new WorkersAiRestClient(rest)` instead. */
export function aiOverRest(rest: ICloudflareAiRest): IAiBinding {
  return new WorkersAiRestClient(rest);
}
