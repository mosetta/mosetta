// The platform's tile palettes a site takes, switched in its workbench: everyone who edits sees
// which are on; only an owner turns one off or on; the base one stays on.
import { describe, expect, it } from 'vitest';
import { DISTRIBUTIONS_PATH, handlePalettesSwitch, needsEditors } from '../src/platform';
import type { IPalettesHere } from '../src/platform';

const AT = `https://acme.mosetta.app${DISTRIBUTIONS_PATH}`;
const KNOWN = [
  { namespace: '@mosetta/ui-kit-react', title: 'UI kit', base: true },
  { namespace: '@mosetta/blog-kit', title: 'Blog kit', base: false },
  { namespace: '@mosetta/i18n-kit', title: 'Languages', base: false },
];

function here(disabled: string[] = []): IPalettesHere & { written: string[][] } {
  const written: string[][] = [];
  return { written, known: () => Promise.resolve(KNOWN), disabled, set: (next) => Promise.resolve(void written.push([...next])).then(() => true) };
}

describe('switching the site\'s tile palettes', () => {
  it('everyone who edits sees which are on; an owner turns one off — never the base one, never one the platform has not', async () => {
    const h = here(['@mosetta/i18n-kit']);
    const put = (body: unknown, owner = true) => handlePalettesSwitch(new Request(AT, { method: 'PUT', body: JSON.stringify(body) }), h, owner);
    expect(await (await handlePalettesSwitch(new Request(AT), h, false)).json()).toEqual({ distributions: KNOWN, disabled: ['@mosetta/i18n-kit'], owner: false });
    expect((await put({ disabled: ['@mosetta/blog-kit'] }, false)).status, 'an editor who does not own it').toBe(403);
    expect(await (await put({ disabled: ['@mosetta/ui-kit-react'] })).json()).toMatchObject({ error: { code: 'BASE_DISTRIBUTION' } });
    expect(await (await put({ disabled: ['someone-else'] })).json()).toMatchObject({ error: { code: 'UNKNOWN_DISTRIBUTION' } });
    expect((await put({ disabled: '@mosetta/blog-kit' })).status).toBe(400);
    expect(h.written, 'nothing written by a refusal').toEqual([]);
    const done = await put({ disabled: ['@mosetta/i18n-kit', '@mosetta/blog-kit'] });
    expect(await done.json()).toEqual({ distributions: KNOWN, disabled: ['@mosetta/i18n-kit', '@mosetta/blog-kit'], owner: true });
    expect(h.written).toEqual([['@mosetta/i18n-kit', '@mosetta/blog-kit']]);
    expect((await handlePalettesSwitch(new Request(AT, { method: 'POST' }), h, true)).status).toBe(405);
    expect((await handlePalettesSwitch(new Request(AT), null, true)).status).toBe(501);
    expect(needsEditors(new Request(AT), () => false), 'the shared Worker reads the project\'s members — its owners too — for it').toBe(true);
  });
});
