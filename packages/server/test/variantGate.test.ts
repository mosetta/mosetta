import { describe, expect, it, vi } from 'vitest';
import { RequestTrace } from '@mosetta/telemetry-core';
import { inwardHeaders, outward } from '../src/factory/boundaryHeaders';
import { recordVariantExposure, variantAttrs, withPageVariants } from '../src/factory/variantGate';
import type { IVariantVisit } from '../src/factory/variantGate';
import { VariantPassportCodec } from '../src/factory/variantPassport';
import type { IGateDeps, ILineChosen, ISiteAsked } from '../src/factory/gateRouting';

const id = '@example/content:main';
const point = 'mosetta.variant.selector';
const route = new URL('https://a.example/path');
const result = { variants: { [id]: { branch: 'test', ttlSec: 60 } } };

function context(invoke: (req: Request) => Promise<Response>, overrides: { actions?: string[]; cookie?: string; url?: URL; user?: string } = {}) {
  const request = new Request(overrides.url ?? route, { headers: { cookie: overrides.cookie ?? '', authorization: 'private' } });
  const actions = (overrides.actions ?? ['pick']).map((name) => ({ name, provides: [point] }));
  const offers = new Map([['@example/content@1.2.3/Choice/server', { actions, handlers: [] }]]);
  const tileDescriptorFor = vi.fn(() => Promise.resolve({ offers }));
  const deps = { knowledge: { tileDescriptorFor } } as unknown as IGateDeps;
  const visit: IVariantVisit = { env: { VARIANT_SECRET: 'test key', variantSubject: () => Promise.resolve(overrides.user) } };
  const ctx = {
    request, site: { selector: 'tenant' } as ISiteAsked, visit, invoke, codec: new VariantPassportCodec(),
    line: { url: new URL(request.url), variantIds: [id], disabled: [] } as unknown as ILineChosen,
  };
  return { resolve: () => withPageVariants(deps, ctx), tileDescriptorFor, visit };
}

describe('variant selection boundary', () => {
  it('only carries branch names, retains a UUID on account changes and isolates hosts', async () => {
    const calls: string[] = [];
    async function select(req: Request) {
      expect(req.headers.has('authorization')).toBe(false);
      expect(req.headers.has('cookie')).toBe(false);
      const input = await req.json() as { visitorId: string };
      calls.push(input.visitorId);
      return Response.json({ ...result, visitorId: 'poison', meta: { key: 'secret' } });
    }
    const first = context(select, { user: 'someone' });
    expect((await first.resolve()).variants).toBe(id + '=test');
    const cookie = first.visit.cookie!.split(';')[0];
    const raw = atob(cookie.slice('mz_seg='.length).split('.')[0]);
    expect(raw).not.toMatch(/poison|secret|someone/);
    const same = context(select, { cookie, user: 'someone' });
    expect((await same.resolve()).variants).toBe(id + '=test');
    expect(same.tileDescriptorFor).not.toHaveBeenCalled();
    await context(select, { cookie, user: 'else' }).resolve();
    expect(calls[0]).toBe(calls[1]);
    await context(select, { cookie, user: 'someone', url: new URL('https://b.example/') }).resolve();
    expect(calls[2]).not.toBe(calls[0]);
  });

  it('does not trust an ambiguous owner, extension response, or malformed assignment', async () => {
    const invoke = vi.fn(() => Promise.resolve(Response.json(result)));
    expect((await context(invoke, { actions: ['one', 'two'] }).resolve()).variants).toBe('');
    expect(invoke).not.toHaveBeenCalled();
    for (const response of [
      Response.json({ variants: { [id]: { branch: 'a,b=c', ttlSec: 10 } } }),
      Response.json({ variants: { [id]: { branch: 'b', ttlSec: -1 } } }),
      Response.json(result, { status: 500 }), new Response('{'), new Response('x'.repeat(150000)),
      new Response(null, { status: 403 }),
    ]) {
      expect((await context(() => Promise.resolve(response)).resolve()).variants).toBe('');
    }
  });

  it('uses the default even when the response body stalls after headers', async () => {
    vi.useFakeTimers();
    try {
      const probe = context(() => Promise.resolve(new Response(new ReadableStream())));
      const run = probe.resolve();
      await vi.waitFor(() => expect(probe.tileDescriptorFor).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(3100);
      expect((await run).variants).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not forward a forged passport or internal headers', () => {
    const headers = inwardHeaders(new Headers({
      'x-mosetta-variants': 'bad', 'x-mosetta-variants-preview': '1', cookie: 'mz_seg=forged; theme=day',
    }));
    expect([...headers]).toEqual([['cookie', 'theme=day']]);
    expect(outward(new Response(null, { headers: { 'set-cookie': 'mz_seg=forged' } })).headers.has('set-cookie')).toBe(false);
  });

  it('keeps the vouched word and the QA mark on the visit for telemetry', async () => {
    const plain = context(() => Promise.resolve(Response.json(result)));
    expect((await plain.resolve()).variants).toBe(id + '=test');
    expect(plain.visit).toMatchObject({ variants: id + '=test', preview: false });
    const select = vi.fn(() => Promise.resolve(Response.json(result)));
    const qa = context(select, { url: new URL('https://a.example/path?__exp=main=A') });
    expect((await qa.resolve()).variants).toBe(id + '=A');
    expect(qa.visit).toMatchObject({ variants: id + '=A', preview: true });
    expect(select).not.toHaveBeenCalled();
    expect(variantAttrs({})).toBeUndefined();
    expect(variantAttrs({ variants: '@acme/geo-kit:eu_promo=eu,' + id + '=bold', preview: true })).toEqual({
      experiments: JSON.stringify({ '@acme/geo-kit:eu_promo': 'eu', [id]: 'bold' }), experimentsPreview: true,
    });
  });

  it('counts one exposure per experiment of a shown page and marks QA visits', () => {
    const trace = new RequestTrace({ projectId: 'p1', visitorHash: 'v1' });
    const recorded = vi.spyOn(trace, 'step');
    const visit: IVariantVisit = { variants: '@acme/geo-kit:eu_promo=eu,' + id + '=bold' };
    const shown = (status: number, headers: Record<string, string> = {}) => ({
      telemetry: { trace }, method: 'GET', answer: new Response(null, { status, headers }),
    });
    const attrs = { experiments: JSON.stringify({ '@acme/geo-kit:eu_promo': 'eu', [id]: 'bold' }) };

    recordVariantExposure(visit, shown(200, { 'content-type': 'application/json' }));
    recordVariantExposure(visit, shown(404, { 'content-type': 'text/html' }));
    recordVariantExposure(visit, { ...shown(200, { 'content-type': 'text/html' }), method: 'HEAD' });
    recordVariantExposure(visit, { ...shown(200, { 'content-type': 'text/html' }), telemetry: undefined });
    expect(recorded).not.toHaveBeenCalled();

    recordVariantExposure(visit, shown(200, { 'content-type': 'text/html; charset=utf-8' }));
    recordVariantExposure(visit, shown(304));
    recordVariantExposure({ ...visit, preview: true }, shown(200, { 'content-type': 'application/json', 'x-mosetta-document': '1' }));
    expect(recorded.mock.calls.map(([name, stage, extra]) => [name, stage, extra?.statusCode, extra?.attrs])).toEqual([
      ['exposure', 'route', 200, { ...attrs, experiment: '@acme/geo-kit:eu_promo', branch: 'eu' }],
      ['exposure', 'route', 200, { ...attrs, experiment: id, branch: 'bold' }],
      ['exposure', 'route', 304, { ...attrs, experiment: '@acme/geo-kit:eu_promo', branch: 'eu' }],
      ['exposure', 'route', 304, { ...attrs, experiment: id, branch: 'bold' }],
      ['exposure', 'route', 200, { ...attrs, experimentsPreview: true, experiment: '@acme/geo-kit:eu_promo', branch: 'eu' }],
      ['exposure', 'route', 200, { ...attrs, experimentsPreview: true, experiment: id, branch: 'bold' }],
    ]);
  });
});
