import { describe, expect, it } from 'vitest';
import { resolveSlotExtensions } from '../../server/src/ssr/extensions';
import { COLLECTOR, disabledAtPath, renderDisabledOf } from '../src/palettes/installedServices';

const service = COLLECTOR.palette;
const consent = { palette: service, source: 'host', version: '0.1.0', required: ['actions.invoke'], granted: ['actions.invoke'], revision: 1 } as const;
const target = 'workbench.home.banners';
const home = '@example/shell@1.2.3/home/component';
const guest = service + '@0.1.0/banner/component';
const independent = '@example/hello@1.0.0/banner/component';
const doc = { id: 'home', reference: home, children: [] };
const catalog = {
  [home]: { id: home, definesSlots: [target], dependencies: [] },
  [guest]: { id: guest, extendsSlot: { target }, dependencies: [] },
  [independent]: { id: independent, extendsSlot: { target }, dependencies: [] },
};

function guests(project: Parameters<typeof renderDisabledOf>[0]) {
  const disabledDistributions = disabledAtPath('/workbench', project.disabledDistributions, renderDisabledOf(project));
  return resolveSlotExtensions({ doc, catalog, disabledDistributions })[target]?.map(({ reference }) => reference);
}

describe('service guests in the Workbench', () => {
  it('only mounts guests with consent for the trusted host and removes them on revocation', () => {
    expect(guests({})).toEqual([independent]);
    expect(guests({ paletteCapabilities: [{ ...consent, source: 'ext/other' }] })).toEqual([independent]);
    expect(guests({ paletteCapabilities: [consent] })).toEqual([independent, guest]);
    expect(guests({ paletteCapabilities: [{ ...consent, granted: [] }] })).toEqual([independent]);
    expect(guests({ paletteCapabilities: [{ ...consent, required: [] }] })).toEqual([independent]);
    expect(guests({ paletteCapabilities: [consent], disabledDistributions: [service] })).toEqual([independent]);
  });

  it('keeps installation and per-operation authorization available before granting consent', () => {
    const off = ['@example/user-disabled'];
    const renderDisabled = renderDisabledOf({ disabledDistributions: off });
    expect(disabledAtPath('/api/server-action/', off, renderDisabled)).toEqual(off);
    expect(disabledAtPath('/api/server-action/' + service + '@0.1.0/home/server/read', off, renderDisabled)).toEqual(off);
    expect(disabledAtPath('/workbench', off, renderDisabled)).toContain(service);
    expect(disabledAtPath('/workbench', off, renderDisabled)).toContain(off[0]);
  });
});
