// Versions in the editor (ADR-0061): which version a branch offers, what of a page is outdated, the
// updates window's groups, and how a block's settings move to its new version.
import { describe, expect, it } from 'vitest';
import type { ICatalogEntry, IDistributionEntry, IModuleTreeNodeDoc } from '../../content/src/model';
import { catalogVersions } from '../../editor/modules/content/catalogVersions';
import { outdatedNodes, upgradeChanges, upgradeGroups, withLatestTools } from '../../editor/modules/content/blockUpgrades';

const ref = (ns: string, name: string, version: string) => `_ns_${ns}_t_component_n_${name}_v_${version.replace(/\./g, '_')}`;
const entry = (ns: string, name: string, version: string, extra: Partial<ICatalogEntry> = {}): ICatalogEntry => ({
  id: ref(ns, name, version),
  reference: { namespace: ns, name, version, type: 'component' },
  hasEditor: true,
  ...extra,
});
const distribution = (ns: string, version: string, changes?: string): IDistributionEntry => ({
  id: `_ns_${ns}_t_distribution_n_${ns}_v_${version.replace(/\./g, '_')}`,
  namespace: ns,
  version,
  title: ns === 'kit' ? 'Kit' : ns,
  ...(changes ? { changes } : {}),
});

const components = [
  entry('kit', 'button', '0.0.9'), entry('kit', 'button', '0.0.10'),
  entry('kit', 'card', '0.0.9'),
  entry('kit', 'slider', '0.0.10'),
  entry('blog', 'list', '1.0.0'),
];
const distributions = [distribution('kit', '0.0.9'), distribution('kit', '0.0.10', 'Buttons got a ghost look.'), distribution('blog', '1.0.0')];
const versions = catalogVersions(components, distributions);

describe('the catalog\'s versions', () => {
  it('the latest first, as numbers', () => {
    expect(versions.versions('kit')).toEqual(['0.0.10', '0.0.9']);
    expect(versions.latest('kit')).toBe('0.0.10');
    expect(versions.distribution('kit', '0_0_10')?.changes, 'either spelling').toBe('Buttons got a ghost look.');
  });

  it('a block\'s newer version: the latest that HAS the block; none for the latest, a prefab, an unknown block', () => {
    expect(versions.upgradeOf(ref('kit', 'button', '0.0.9'))).toMatchObject({ to: ref('kit', 'button', '0.0.10'), fromVersion: '0.0.9', toVersion: '0.0.10', name: 'button' });
    expect(versions.upgradeOf(ref('kit', 'card', '0.0.9')), 'the card left the kit in 0.0.10: nothing to move to').toBeNull();
    expect(versions.upgradeOf(ref('kit', 'button', '0.0.10'))).toBeNull();
    expect(versions.upgradeOf('_ns_site_t_prefab_n_hero_v_live')).toBeNull();
  });

  it('where a placed block comes from: its distribution and version, a newer one marked; none for a prefab or a tool', () => {
    expect(versions.placedAt(ref('kit', 'button', '0.0.9'))).toEqual({ namespace: 'kit', version: '0.0.9', newer: '0.0.10' });
    expect(versions.placedAt(ref('kit', 'button', '0.0.10'))).toEqual({ namespace: 'kit', version: '0.0.10', newer: null });
    expect(versions.placedAt('_ns_site_t_prefab_n_hero_v_live'), 'a prefab is live').toBeNull();
    const withTool = catalogVersions([...components, entry('tool', 'page', '0.0.1'), entry('tool', 'page', '0.0.2')], [...distributions, { ...distribution('tool', '0.0.2'), internal: true }]);
    expect(withTool.placedAt(ref('tool', 'page', '0.0.1')), 'a tool runs at its latest, whatever the page names').toBeNull();
  });

  it('a tool\'s blocks led to their latest in a document — root, fallback, children; content blocks as written', () => {
    const withTool = catalogVersions(
      [...components, entry('tool', 'page', '0.0.1'), entry('tool', 'page', '0.0.3'), entry('tool', 'fallback', '0.0.3')],
      [...distributions, { ...distribution('tool', '0.0.3'), internal: true }],
    );
    const doc = { id: 'home', reference: ref('tool', 'page', '0.0.1'), fallback: ref('tool', 'fallback', '0.0.1'), children: [{ id: 'b', reference: ref('kit', 'button', '0.0.9'), children: [] }] };
    const led = withLatestTools(doc, withTool);
    expect([led.reference, led.fallback, led.children[0].reference]).toEqual([ref('tool', 'page', '0.0.3'), ref('tool', 'fallback', '0.0.3'), ref('kit', 'button', '0.0.9')]);
    expect(led.children[0], 'an untouched branch is the same object').toBe(doc.children[0]);
    expect(withLatestTools(led, withTool), 'nothing to lead: the document itself').toBe(led);
  });

  it('what changed on the way, oldest first', () => {
    expect(versions.changesBetween('kit', '0.0.9', '0.0.10')).toEqual([{ version: '0.0.10', changes: 'Buttons got a ghost look.' }]);
    expect(versions.changesBetween('kit', '0.0.10', '0.0.10')).toEqual([]);
  });
});

describe('the page\'s outdated blocks', () => {
  const doc: IModuleTreeNodeDoc = {
    id: 'home',
    reference: ref('kit', 'button', '0.0.9'),
    children: [
      { id: 'b1', reference: ref('kit', 'button', '0.0.9'), settings: { text: 'Buy' }, children: [] },
      { id: 'b2', reference: ref('kit', 'button', '0.0.10'), children: [] },
      { id: 'c1', reference: ref('kit', 'card', '0.0.9'), children: [{ id: 'b3', reference: ref('kit', 'button', '0.0.9'), children: [] }] },
    ],
  };

  it('in document order, the root included; a disconnected distribution offered nothing', () => {
    expect(outdatedNodes(doc, versions).map((n) => n.nodeId)).toEqual(['home', 'b1', 'b3']);
    expect(outdatedNodes(doc, versions, ['kit'])).toEqual([]);
    expect(outdatedNodes(null, versions)).toEqual([]);
  });

  it('grouped by distribution for the window: from which versions to which, its blocks counted, what changed', () => {
    const [group] = upgradeGroups(outdatedNodes(doc, versions), versions);
    expect(group).toEqual({
      namespace: 'kit',
      title: 'Kit',
      toVersion: '0.0.10',
      fromVersions: ['0.0.9'],
      blocks: [{ name: 'button', count: 3 }],
      changes: [{ version: '0.0.10', changes: 'Buttons got a ghost look.' }],
    });
  });

  it('a block\'s settings move under its new defaults, through its own upgrade', async () => {
    const holder = {
      getModule: () => undefined,
      loadModule: async (id: string) => {
        await Promise.resolve();
        if (id === ref('kit', 'button', '0.0.10')) return { module: { defaultSettings: () => ({ text: 'Button', look: 'solid' }) } };
        if (id === ref('kit', 'button', '0.0.10').replace('_t_component_', '_t_editor_')) {
          return { module: { upgrade: (settings: Record<string, unknown>, from: string) => ({ ...settings, migratedFrom: from }) } };
        }
        return undefined;
      },
    };
    const [b1] = outdatedNodes(doc, versions).filter((n) => n.nodeId === 'b1');
    const [change] = await upgradeChanges(holder as never, [b1], components);
    expect(change).toEqual({
      nodeId: 'b1',
      reference: ref('kit', 'button', '0.0.10'),
      settings: { text: 'Buy', look: 'solid', migratedFrom: '0.0.9' },
    });
  });
});

describe('a tool\'s own blocks', () => {
  it('are offered no update — the editor\'s page root follows the framework the page runs on', () => {
    const tool = catalogVersions(
      [entry('editor', 'page', '0.0.1', { isRoot: true }), entry('editor', 'page', '0.0.2', { isRoot: true })],
      [{ ...distribution('editor', '0.0.1'), internal: true }, { ...distribution('editor', '0.0.2'), internal: true }],
    );
    const doc: IModuleTreeNodeDoc = { id: 'home', reference: ref('editor', 'page', '0.0.1'), children: [] };
    expect(tool.upgradeOf(doc.reference), 'a newer version is there').not.toBeNull();
    expect(outdatedNodes(doc, tool)).toEqual([]);
  });
});
