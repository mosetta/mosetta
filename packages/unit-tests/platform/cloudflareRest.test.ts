// Cloudflare's own services over its REST API, for code with a token rather than a binding: the
// browser's screenshot and a Workers AI model, through the same shapes the bindings are seen through.
import { describe, expect, it } from 'vitest';
import { WorkersAiRestClient, WorkersAiTranscriber } from '../../models/src/models';
import { CloudflareBrowserRestAdapter, PageScreenshotService } from '../../web-scout/src/web-scout';

interface IAsked { url: string; authorization: string | null; body: Record<string, unknown> }

function cloudflare(answer: (url: string) => Response) {
  const asked: IAsked[] = [];
  const fetchImpl = ((input: string, init: RequestInit = {}) => {
    asked.push({ url: input, authorization: new Headers(init.headers).get('authorization'), body: JSON.parse(init.body as string) as Record<string, unknown> });
    return Promise.resolve(answer(input));
  }) as unknown as typeof fetch;
  return { asked, rest: { accountId: 'acc-1', token: 'cf-token', fetchImpl } };
}

describe('Cloudflare over its REST API', () => {
  it('a screenshot: the account\'s browser asked with the token, the picture as it came', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const { asked, rest } = cloudflare(() => new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } }));
    const shot = await new PageScreenshotService(new CloudflareBrowserRestAdapter(rest)).firstScreen('https://acme.com/');
    expect(asked[0].url).toBe('https://api.cloudflare.com/client/v4/accounts/acc-1/browser-rendering/screenshot');
    expect(asked[0].authorization).toBe('Bearer cf-token');
    expect(asked[0].body).toMatchObject({ url: 'https://acme.com/', screenshotOptions: { type: 'jpeg' } });
    // a page that never goes quiet is photographed as it stands when the time is up — no timeout in place of a picture
    expect(asked[0].body).toMatchObject({ bestAttempt: true, gotoOptions: { waitUntil: 'networkidle2', timeout: 15_000 } });
    expect(new Uint8Array(shot.bytes)).toEqual(jpeg);
    const refused = cloudflare(() => Response.json({ success: false, errors: [{ message: 'Authentication error' }] }, { status: 403 }));
    await expect(new PageScreenshotService(new CloudflareBrowserRestAdapter(refused.rest)).firstScreen('https://acme.com/')).rejects.toThrow(/403 .*Authentication error/);
  });

  it('a model: run at its name with its slashes, the result unwrapped; a refusal says what Cloudflare said', async () => {
    const { asked, rest } = cloudflare(() => Response.json({ success: true, result: { text: '  hello   there ', transcription_info: { language: 'en' } } }));
    const said = await new WorkersAiTranscriber(new WorkersAiRestClient(rest)).transcribe(new Uint8Array([1, 2, 3]).buffer);
    expect(asked[0].url).toBe('https://api.cloudflare.com/client/v4/accounts/acc-1/ai/run/@cf/openai/whisper-large-v3-turbo');
    expect(asked[0].body).toEqual({ audio: 'AQID', vad_filter: true });
    expect(said).toEqual({ text: 'hello there', language: 'en' });
    const refused = cloudflare(() => Response.json({ success: false, errors: [{ message: 'no route for that model' }] }, { status: 400 }));
    await expect(new WorkersAiRestClient(refused.rest).run('@cf/x/y', {})).rejects.toThrow('Workers AI refused @cf/x/y: 400 no route for that model');
  });
});
