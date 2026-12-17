// Optional server-side proxy for "Describe with AI" in Media 2.0 upload modal.
// Uses existing project/host AI vision configuration, checks project permissions, and returns
// a graceful unavailable response when no AI provider is configured.
import type { ProjectSecrets } from '@mosetta/server/secrets';
import { boundedBody, jsonError } from './hostHeaders';

export const MEDIA_DESCRIBE_PATH = '/__mosetta__/media/describe';

const MAX_DESCRIBE_BODY_BYTES = 512 * 1024;
const MAX_IMAGE_DATA_URL_CHARS = 360 * 1024;
const DATA_URL_RE = /^data:(image\/(?:webp|jpeg|png|gif));base64,([A-Za-z0-9+/=]+)$/;
const DESCRIBE_TIMEOUT_MS = 15_000;

export interface IMediaDescribeInput {
  readonly imageDataUrl: string;
  readonly mimeType: string;
  readonly base64: string;
  readonly filename?: string;
}

export interface IMediaDescribeOutput {
  readonly title: string;
  readonly description: string;
}

export interface IMediaDescriberPort {
  isAvailable(): Promise<boolean>;
  describe(input: IMediaDescribeInput): Promise<IMediaDescribeOutput>;
}

interface IResolvedVisionProvider {
  readonly kind: 'openai' | 'anthropic' | 'openrouter' | 'gemini';
  readonly apiKey: string;
  readonly model: string;
}

const PROMPT = 'Describe this image for a website media library and HTML alt text. Return ONLY strict JSON: {"title":"concise 2-6 word title","description":"clear 1-2 sentence alt description under 240 chars"}.';

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

async function resolveProjectSecret(secrets: ProjectSecrets, projectId: string, name: string): Promise<string | null> {
  const fromEditor = await secrets.resolve(projectId, '@mosetta/editor', 'media', name);
  if (fromEditor?.trim()) return fromEditor.trim();
  const fromAssistant = await secrets.resolve(projectId, '@mosetta/assistant', 'assistant', name);
  return fromAssistant?.trim() || null;
}

async function resolveVisionProvider(
  secrets: ProjectSecrets | null | undefined,
  projectId: string | null | undefined,
): Promise<IResolvedVisionProvider | null> {
  if (!secrets || !projectId) return null;
  const [openai, anthropic, openrouter, gemini, customModel] = await Promise.all([
    resolveProjectSecret(secrets, projectId, 'OPENAI_API_KEY'),
    resolveProjectSecret(secrets, projectId, 'ANTHROPIC_API_KEY'),
    resolveProjectSecret(secrets, projectId, 'OPENROUTER_API_KEY'),
    resolveProjectSecret(secrets, projectId, 'GEMINI_API_KEY'),
    resolveProjectSecret(secrets, projectId, 'MEDIA_DESCRIBE_MODEL'),
  ]);
  if (openai) return { kind: 'openai', apiKey: openai, model: customModel ?? 'gpt-4o-mini' };
  if (anthropic) return { kind: 'anthropic', apiKey: anthropic, model: customModel ?? 'claude-haiku-4-5-20251001' };
  if (openrouter) return { kind: 'openrouter', apiKey: openrouter, model: customModel ?? 'openai/gpt-4o-mini' };
  if (gemini) return { kind: 'gemini', apiKey: gemini, model: customModel ?? 'gemini-2.0-flash' };
  return null;
}

function parseJsonReply(rawText: string): IMediaDescribeOutput | null {
  const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as { title?: unknown; description?: unknown };
    const title = typeof parsed.title === 'string' ? parsed.title.trim().slice(0, 200) : '';
    const description = typeof parsed.description === 'string' ? parsed.description.trim().slice(0, 2000) : '';
    if (!title && !description) return null;
    return { title: title || description.slice(0, 80), description };
  } catch {
    // fallback: unparseable model reply handled cleanly by caller
    return null;
  }
}

interface IVisionCallContext {
  readonly prompt: string;
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
}

async function requestOpenAiVision(
  provider: IResolvedVisionProvider,
  input: IMediaDescribeInput,
  ctx: IVisionCallContext,
): Promise<string | null> {
  const url = provider.kind === 'openai'
    ? 'https://api.openai.com/v1/chat/completions'
    : 'https://openrouter.ai/api/v1/chat/completions';
  const res = await ctx.fetchImpl(url, {
    method: 'POST',
    signal: ctx.signal,
    headers: { authorization: `Bearer ${provider.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: provider.model,
      max_tokens: 220,
      messages: [{ role: 'user', content: [
        { type: 'text', text: ctx.prompt },
        { type: 'image_url', image_url: { url: input.imageDataUrl } },
      ] }],
    }),
  });
  if (!res.ok) return null;
  const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
  return data.choices?.[0]?.message?.content ?? null;
}

async function requestAnthropicVision(
  provider: IResolvedVisionProvider,
  input: IMediaDescribeInput,
  ctx: IVisionCallContext,
): Promise<string | null> {
  const res = await ctx.fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: ctx.signal,
    headers: {
      'x-api-key': provider.apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: provider.model,
      max_tokens: 220,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: input.mimeType, data: input.base64 } },
        { type: 'text', text: ctx.prompt },
      ] }],
    }),
  });
  if (!res.ok) return null;
  const data = await res.json() as { content?: Array<{ text?: string }> };
  return data.content?.find((item) => typeof item.text === 'string')?.text ?? null;
}

async function requestGeminiVision(
  provider: IResolvedVisionProvider,
  input: IMediaDescribeInput,
  ctx: IVisionCallContext,
): Promise<string | null> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(provider.model)}:generateContent?key=${encodeURIComponent(provider.apiKey)}`;
  const res = await ctx.fetchImpl(url, {
    method: 'POST',
    signal: ctx.signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [
        { text: ctx.prompt },
        { inline_data: { mime_type: input.mimeType, data: input.base64 } },
      ] }],
    }),
  });
  if (!res.ok) return null;
  const data = await res.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  return data.candidates?.[0]?.content?.parts?.find((part) => typeof part.text === 'string')?.text ?? null;
}

async function requestVisionText(
  provider: IResolvedVisionProvider,
  input: IMediaDescribeInput,
  ctx: IVisionCallContext,
): Promise<string | null> {
  if (provider.kind === 'openai' || provider.kind === 'openrouter') {
    return requestOpenAiVision(provider, input, ctx);
  }
  if (provider.kind === 'anthropic') {
    return requestAnthropicVision(provider, input, ctx);
  }
  return requestGeminiVision(provider, input, ctx);
}

async function callVisionProvider(
  provider: IResolvedVisionProvider,
  input: IMediaDescribeInput,
  fetchImpl: typeof fetch,
): Promise<IMediaDescribeOutput | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DESCRIBE_TIMEOUT_MS);
  const prompt = input.filename ? `${PROMPT} Original filename hint: ${input.filename.slice(0, 120)}` : PROMPT;
  try {
    const text = await requestVisionText(provider, input, { prompt, signal: controller.signal, fetchImpl });
    return text ? parseJsonReply(text) : null;
  } finally {
    clearTimeout(timer);
  }
}

function parseDescribeBody(raw: unknown): IMediaDescribeInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { imageDataUrl, filename } = raw as { imageDataUrl?: unknown; filename?: unknown };
  if (typeof imageDataUrl !== 'string' || imageDataUrl.length > MAX_IMAGE_DATA_URL_CHARS) return null;
  const match = DATA_URL_RE.exec(imageDataUrl);
  if (!match) return null;
  return {
    imageDataUrl,
    mimeType: match[1],
    base64: match[2],
    ...(typeof filename === 'string' ? { filename: filename.slice(0, 200) } : {}),
  };
}

export interface IHandleMediaDescribeOptions {
  readonly secrets?: ProjectSecrets | null;
  readonly projectId?: string | null;
  readonly canEdit: boolean;
  readonly describer?: IMediaDescriberPort | null;
  readonly fetchImpl?: typeof fetch | null;
}

/** Handles GET availability check and POST AI image description for authenticated project editors. */
export async function handleMediaDescribe(
  request: Request,
  options: IHandleMediaDescribeOptions,
): Promise<Response> {
  if (!options.canEdit) return jsonError(403, 'FORBIDDEN');
  if (request.method === 'GET') {
    if (options.describer) {
      return json(200, { available: await options.describer.isAvailable() });
    }
    const provider = await resolveVisionProvider(options.secrets, options.projectId);
    return json(200, { available: provider !== null });
  }
  if (request.method !== 'POST') return jsonError(405, 'METHOD_NOT_ALLOWED');
  let raw: unknown;
  try {
    const bytes = await boundedBody(request, MAX_DESCRIBE_BODY_BYTES);
    if (!bytes) return jsonError(413, 'PAYLOAD_TOO_LARGE');
    raw = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    // fallback: oversized or invalid JSON body maps cleanly to 400
    return jsonError(400, 'BAD_REQUEST');
  }
  const input = parseDescribeBody(raw);
  if (!input) return jsonError(400, 'INVALID_IMAGE');

  if (options.describer) {
    if (!await options.describer.isAvailable()) return json(200, { available: false, status: 'unavailable' });
    try {
      const described = await options.describer.describe(input);
      return json(200, { available: true, ...described });
    } catch {
      // safe: AI description failure must never block uploads
      return json(200, { available: true, status: 'error', message: 'Could not describe this image right now.' });
    }
  }

  const provider = await resolveVisionProvider(options.secrets, options.projectId);
  if (!provider) return json(200, { available: false, status: 'unavailable' });
  try {
    const described = await callVisionProvider(provider, input, options.fetchImpl ?? fetch.bind(globalThis));
    if (!described) {
      return json(200, { available: true, status: 'error', message: 'Could not describe this image right now.' });
    }
    return json(200, { available: true, ...described });
  } catch {
    // safe: AI vision upstream timeout or failure returns non-blocking error status
    return json(200, { available: true, status: 'error', message: 'Could not describe this image right now.' });
  }
}
