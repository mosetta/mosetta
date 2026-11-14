// A site's icon as its own data (@mosetta/content/siteIcon): an SVG made safe, any other picture as
// its bytes; kept in the site's content under a tag of its own bytes, a pointer turned to it; read
// back as it is served — never trusting what was stored.
import { describe, expect, it } from 'vitest';
import {
  cleanSvg, fetchedIcon, ICON_BYTES_MAX, pictureIcon, readSiteIcon, removeSiteIcon, siteIconAddress, SiteIconError, siteIconPictureOf, siteIconPointerOf, siteIconTagOf, SVG_MAX, svgIcon,
  writeSiteIcon,
} from '../../content/src/siteIcon';
import { ICON_PATH, iconDataPath } from '../../content/src/paths';

const SVG = '<svg viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#123"/><circle cx="32" cy="32" r="14" fill="#fc0"/></svg>';
const SAFE = SVG.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');

function documents() {
  const held = new Map<string, unknown>();
  return {
    held,
    read: (path: string) => Promise.resolve(held.has(path) ? JSON.parse(JSON.stringify(held.get(path))) as unknown : null),
    write: (path: string, json: unknown) => {
      held.set(path, JSON.parse(JSON.stringify(json)));
      return Promise.resolve();
    },
    delete: (path: string) => {
      held.delete(path);
      return Promise.resolve();
    },
  };
}

describe('a site\'s icon', () => {
  it('an SVG is kept only with shapes: its namespace added, its prolog and comments gone; anything that runs or reaches out refuses it', () => {
    expect(cleanSvg(`<?xml version="1.0"?>\n<!-- drawn -->${SVG}`)).toBe(SAFE);
    for (const bad of [
      '<svg><script>alert(1)</script></svg>', '<svg onload="alert(1)"></svg>', '<svg><a href="https://evil.example"><rect/></a></svg>',
      '<svg><image xlink:href="https://x/y.png"/></svg>', '<svg><foreignObject><div/></foreignObject></svg>', '<svg><rect fill="url(https://x/#a)"/></svg>',
      '<svg><style>@import url(x)</style></svg>', '<svg><rect fill="url(data:x)"/></svg>', '<!DOCTYPE svg [<!ENTITY a "b">]><svg></svg>',
      '<div></div>', `<svg>${'x'.repeat(SVG_MAX)}</svg>`, '<svg><set attributeName="href" to="javascript:alert(1)"/></svg>',
    ]) expect(cleanSvg(bad), bad.slice(0, 40)).toBeNull();
    expect(cleanSvg('<svg><defs><linearGradient id="g"/></defs><rect fill="url(#g)"/><use href="#g"/></svg>'), 'its own parts by #').not.toBeNull();
    expect(svgIcon(SVG)).toEqual({ type: 'image/svg+xml', svg: SAFE });
    expect(() => svgIcon('<svg><script/></svg>')).toThrow(SiteIconError);
  });

  it('any other picture by its type — an .ico by either of its names or its address; what is no picture, empty or too large is refused in words', async () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    expect(pictureIcon(png, 'image/png; charset=binary')).toEqual({ type: 'image/png', base64: btoa(String.fromCharCode(...png)) });
    expect(pictureIcon(new Uint8Array([0, 0, 1, 0]), 'image/vnd.microsoft.icon')).toMatchObject({ type: 'image/x-icon' });
    expect(pictureIcon(new Uint8Array([0, 0, 1, 0]), 'application/octet-stream', 'https://old.example/favicon.ico')).toMatchObject({ type: 'image/x-icon' });
    expect(pictureIcon(new TextEncoder().encode(SVG), 'image/svg+xml')).toEqual({ type: 'image/svg+xml', svg: SAFE });
    expect(() => pictureIcon(new TextEncoder().encode('<svg onload="x"></svg>'), 'text/plain', 'https://old.example/i.svg')).toThrow(/shapes only/);
    expect(() => pictureIcon(new TextEncoder().encode('<html>'), 'text/html', 'https://old.example/x')).toThrow(/no picture/);
    expect(() => pictureIcon(new Uint8Array(0), 'image/png')).toThrow(/empty/);
    expect(() => pictureIcon(new Uint8Array(ICON_BYTES_MAX + 1), 'image/png')).toThrow(/larger/);
    const served = (body: BodyInit, type: string, status = 200) => (() => Promise.resolve(new Response(body, { status, headers: { 'content-type': type } }))) as unknown as typeof fetch;
    expect(await fetchedIcon('https://old.example/favicon.png', served(png, 'image/png'))).toMatchObject({ type: 'image/png' });
    await expect(fetchedIcon('https://old.example/x.png', served('', 'image/png', 404))).rejects.toThrow(/404/);
    await expect(fetchedIcon('http://old.example/x.png', served(png, 'image/png')), 'https only').rejects.toThrow(/https/);
    await expect(fetchedIcon('https://old.example/x.png', () => Promise.reject(new Error('down')))).rejects.toThrow(/could not be read/);
  });

  it('kept in the site\'s content under a tag of its own bytes: the same picture, the same address; a new one takes the old one\'s place; removed — none', async () => {
    const d = documents();
    expect(await readSiteIcon(d)).toBeNull();
    const first = await writeSiteIcon(d, svgIcon(SVG));
    expect(first).toEqual({ tag: expect.stringMatching(/^[0-9a-f]{12}$/) as string, type: 'image/svg+xml' });
    expect(await readSiteIcon(d)).toEqual(first);
    expect(d.held.get(iconDataPath(first.tag))).toEqual({ type: 'image/svg+xml', svg: SAFE });
    expect((await writeSiteIcon(d, svgIcon(SVG))).tag, 'the same picture').toBe(first.tag);
    const second = await writeSiteIcon(d, pictureIcon(new Uint8Array([137, 80, 78, 71]), 'image/png'));
    expect(second.tag).not.toBe(first.tag);
    expect([...d.held.keys()].sort(), 'the picture it replaced is gone').toEqual([ICON_PATH, iconDataPath(second.tag)].sort());
    await removeSiteIcon(d);
    expect(d.held.size).toBe(0);
    expect(await readSiteIcon(d)).toBeNull();
    await expect(removeSiteIcon(d), 'none to remove').resolves.toBeUndefined();
  });

  it('its address names the picture; what is served is made safe again, never trusted to what was stored', () => {
    expect(siteIconAddress('0123456789ab')).toBe('/favicon.ico?i=0123456789ab');
    expect(siteIconTagOf(new URL('https://acme.example/favicon.ico?i=0123456789ab'))).toBe('0123456789ab');
    expect(siteIconTagOf(new URL('https://acme.example/favicon.ico'))).toBeNull();
    expect(siteIconTagOf(new URL('https://acme.example/favicon.ico?i=../../x'))).toBeNull();
    expect(siteIconPointerOf({ tag: '0123456789ab', type: 'image/png' })).toEqual({ tag: '0123456789ab', type: 'image/png' });
    for (const bad of [null, {}, { tag: 'x', type: 'image/png' }, { tag: '0123456789ab', type: 'text/html' }]) expect(siteIconPointerOf(bad)).toBeNull();
    expect(siteIconPictureOf({ type: 'image/svg+xml', svg: SVG })).toEqual({ type: 'image/svg+xml', body: SAFE });
    expect(siteIconPictureOf({ type: 'image/svg+xml', svg: '<svg onload="x"></svg>' }), 'an SVG written past the rules is not served').toBeNull();
    expect(siteIconPictureOf({ type: 'image/png', base64: btoa('abc') })).toEqual({ type: 'image/png', body: new Uint8Array([97, 98, 99]) });
    expect(siteIconPictureOf({ type: 'text/html', base64: btoa('<html>') })).toBeNull();
    expect(siteIconPictureOf({ type: 'image/png', base64: '***' })).toBeNull();
  });
});
