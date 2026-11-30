// An icon drawn by a model (the cabinet's and the assistant's code hold the key): what it is asked,
// from an angle of its own each time. And the host's default icon: mosetta's, handed to the runner —
// a word from outside never. (What a site's icon is and how it is kept: content/siteIcon.test.ts.)
import { describe, expect, it } from 'vitest';
import { ICON_ANGLES, iconPrompt } from '../../host-platform/src/ai';
import { MOSETTA_ICON, MOSETTA_ICON_SVG, withDefaultIcon } from '../../host-platform/src/host';
import { cleanSvg } from '../../content/src/siteIcon';
import { SITE_ICON_HEADER } from '../../server/src/seo';

const SVG = '<svg viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#123"/><circle cx="32" cy="32" r="14" fill="#fc0"/></svg>';

describe('an icon drawn, and the host\'s default', () => {
  it('each drawing takes an angle of its own, and a new one is asked away from the icon there is — the same words drew the same idea every time', () => {
    const brief = { name: 'shop-andy-web', about: 'A sticker shop for developers', colors: ['#1e1b4b', '#fde047'] };
    const first = iconPrompt(brief, () => 0);
    const last = iconPrompt(brief, () => 0.999);
    expect(first).toContain(`This time take this angle: ${ICON_ANGLES[0]}.`);
    expect(last).toContain(`This time take this angle: ${ICON_ANGLES[ICON_ANGLES.length - 1]}.`);
    expect(first).not.toContain('Its icon now');
    const again = iconPrompt({ ...brief, previous: SVG }, () => 0.5);
    expect(again).toContain('Draw a clearly different one');
    expect(again).toContain(SVG);
    expect(again).toContain('Its colours, most used first: #1e1b4b, #fde047.');
  });

  it('the runner is handed mosetta\'s icon as the host\'s default — a word from outside never', () => {
    const forged = new Request('https://acme.mosetta.app/', { headers: { [SITE_ICON_HEADER]: 'https://evil.example/x.png' } });
    expect(withDefaultIcon(forged).headers.get(SITE_ICON_HEADER)).toBe(MOSETTA_ICON);
    expect(cleanSvg(MOSETTA_ICON_SVG), 'mosetta\'s own passes the rules of a site\'s icon').toBe(MOSETTA_ICON_SVG);
  });
});
