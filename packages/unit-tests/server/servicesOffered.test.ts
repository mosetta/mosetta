// What a site offers other sites as services: a palette whose build says so
// (package.json#mosetta `service`) and whose `service` server tile the site holds — the publisher's own. A
// site that takes a palette as a service holds none of its server code, so it never offers it on.
// The parts a palette plays in a workbench (package.json#mosetta `workbench`) are the palette's own — said
// beside the offer, not inside it.
import { describe, expect, it } from 'vitest';
import { servicesOffered } from '../../server/src/siteEndpoints';
import { serviceOf, workbenchOf } from '../../build/src/build.mjs';

const distribution = (namespace: string, version: string, extra: Record<string, unknown> = {}) => ({
  id: `${namespace}@${version}/__palette__/distribution`,
  reference: { type: 'distribution', namespace, name: namespace, version },
  title: `The ${namespace}`,
  ...extra,
});

describe('the services a site offers', () => {
  it('its own palettes that say so, the newest version each', () => {
    const held = new Set(['helper@0.1.0/service/server', 'helper@0.2.0/service/server', '@acme/crm@1.0.0/service/server']);
    const entities = [
      distribution('helper', '0.1.0', { service: { grant: ['@mosetta/editor/content'] } }),
      distribution('helper', '0.2.0', { service: { grant: ['@mosetta/editor/content', '@previews'] }, workbench: { assistant: 'chat.turn', other: 'x.y' }, description: 'Helps' }),
      distribution('@acme/crm', '1.0.0', { service: { grant: ['@acme/crm/leads'] } }),
      // says so, but its server is somebody else's: taken here as a service
      distribution('assistant', '0.3.0', { service: { grant: ['@mosetta/editor'] } }),
      // its server is here, but it offers nothing
      distribution('shop', '0.0.1'),
    ];
    expect(servicesOffered(entities, (id) => held.has(id) || id.startsWith('shop@'))).toEqual([
      { brand: '@acme/crm', version: '1.0.0', title: 'The @acme/crm', grant: ['@acme/crm/leads'] },
      { brand: 'helper', version: '0.2.0', title: 'The helper', description: 'Helps', grant: ['@mosetta/editor/content', '@previews'], workbench: { assistant: 'chat.turn' } },
    ]);
  });
});

describe('a palette\'s offer of itself as a service, as its build reads it', () => {
  it('what it asks to call on a site that takes it — palettes, tiles, the host\'s doors', () => {
    expect(serviceOf(undefined)).toBeNull();
    expect(serviceOf({ grant: ['@mosetta/editor/content', '@mosetta/editor/memory', '@previews', '@previews'] })).toEqual({ grant: ['@mosetta/editor/content', '@mosetta/editor/memory', '@previews'] });
    expect(serviceOf({})).toEqual({ grant: [] });
    expect(serviceOf({ grant: ['@media', '@repositories', '@code'] })).toEqual({ grant: ['@media', '@repositories', '@code'] });
    expect(() => serviceOf({ grant: ['@icon'] }), 'no such door').toThrow(/service\.grant/);
  });

  it('anything else is refused, loudly', () => {
    expect(() => serviceOf({ grant: '@mosetta/editor' })).toThrow(/service\.grant/);
    expect(() => serviceOf({ grant: ['@secrets'] })).toThrow(/service\.grant/);
    expect(() => serviceOf({ grant: ['Bad Brand'] })).toThrow(/service\.grant/);
    expect(() => serviceOf({ grant: [], workbench: { assistant: 'assistant.turn' } }), 'the parts in a workbench are the palette\'s, not the offer\'s').toThrow(/service\.workbench/);
  });
});

describe('the parts a palette plays in a workbench, as its build reads them', () => {
  it('the assistant\'s turn and dictation, each an action of the palette', () => {
    expect(workbenchOf(undefined)).toBeNull();
    expect(workbenchOf({})).toBeNull();
    expect(workbenchOf({ assistant: 'assistant.turn' })).toEqual({ assistant: 'assistant.turn' });
    expect(workbenchOf({ assistant: 'assistant.turn', transcribe: 'assistant.transcribe' })).toEqual({ assistant: 'assistant.turn', transcribe: 'assistant.transcribe' });
  });

  it('anything else is refused, loudly', () => {
    expect(() => workbenchOf({ assistant: '/etc/passwd' })).toThrow(/workbench\.assistant/);
    expect(() => workbenchOf({ assistant: 7 })).toThrow(/workbench\.assistant/);
    expect(() => workbenchOf({ other: 'x.y' })).toThrow(/workbench\.other/);
    expect(() => workbenchOf('assistant.turn')).toThrow(/workbench names the parts/);
  });
});
