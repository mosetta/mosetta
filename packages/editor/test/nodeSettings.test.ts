import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EditingSession } from '@mosetta/content';
import type { IBlueprintNodeDoc, ICatalogEntry, IEditingState } from '@mosetta/content';
import { DI_CONTAINER_TOKEN, DiContainer } from '@mosetta/di';
import { ProvideDi } from '@mosetta/react/internal';
import { TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
import type { ITilesHolder } from '@mosetta/runtime/client';
import { findCatalogEntry } from '../tiles/content/formRoot';
import { resolveSelectedTarget } from '../tiles/content/lazyComponentSettings';
import { HostedForm, SelectedBlockSettings } from '../tiles/content/nodeSettingsHosted';
import { PrefabPartSettingsView } from '../tiles/content/nodeSettingsNotices';

function makeDi(): DiContainer {
  const di = new DiContainer();
  di.registerValueOfToken(DI_CONTAINER_TOKEN, di);
  di.registerValueOfToken(TILES_HOLDER_TOKEN, {
    getModule: () => undefined,
    loadModule: () => Promise.resolve({ reference: '', error: new Error('not loaded') }),
    prepare: () => Promise.resolve(undefined),
  } as unknown as ITilesHolder);
  return di;
}

function makeEntry(overrides: Partial<ICatalogEntry> = {}): ICatalogEntry {
  return {
    id: '@mosetta/docs@0.0.20/cardGrid/component',
    reference: {
      namespace: '@mosetta/docs',
      name: 'cardGrid',
      type: 'component',
      version: '0.0.20',
    },
    assets: ['cardGrid.styles.css'],
    dependencies: [],
    hasEditor: false,
    hasSettings: true,
    settingsUrl: 'https://code.mosetta.link/projects/docs/@mosetta/docs@0.0.20/cardGrid/cardGrid.component.json',
    base: 'https://code.mosetta.link/projects/docs/',
    ...overrides,
  };
}

function makeDoc(reference: string): IBlueprintNodeDoc {
  return {
    id: 'root',
    reference: '@mosetta/editor@0.0.107/page',
    children: [{ id: 'card-1', reference, settings: { title: 'Guides' }, children: [] }],
  };
}

function makeState(doc: IBlueprintNodeDoc, selectedNodeId: string): IEditingState {
  return {
    kind: 'pages',
    pageName: 'home',
    draftId: null,
    revision: 9,
    doc,
    selectedNodeId,
    insertionPoint: null,
    inspecting: true,
    dirty: false,
    saving: false,
    savedAt: null,
    saveError: null,
    target: null,
    seq: null,
    conflict: null,
    previewOverrides: undefined,
  } as unknown as IEditingState;
}

describe('editor node settings catalog lookup and non-blocking loading diagnostics', () => {
  it('matches short blueprint references against canonical component catalog IDs', () => {
    const cardGrid = makeEntry();
    const doc = makeDoc('@mosetta/docs@0.0.20/cardGrid');
    const state = makeState(doc, 'card-1');

    expect(findCatalogEntry([cardGrid], '@mosetta/docs@0.0.20/cardGrid')?.id).toBe(cardGrid.id);
    expect(findCatalogEntry([cardGrid], '@mosetta/docs@0.0.20/cardGrid/component')?.id).toBe(cardGrid.id);

    const target = resolveSelectedTarget({
      state,
      components: [cardGrid],
      treeOf: () => null,
      disabled: [],
      hostKnown: true,
    });
    expect(target.entry?.id).toBe(cardGrid.id);
    expect(target.hosted).toBe(false);
  });

  it('renders schema settings form without data-form-loading for short-ref blocks without a custom editor facet', () => {
    const cardGrid = makeEntry();
    const doc = makeDoc('@mosetta/docs@0.0.20/cardGrid');
    const state = makeState(doc, 'card-1');
    const node = doc.children[0];
    const session = {} as EditingSession;

    const html = renderToStaticMarkup(createElement(SelectedBlockSettings, {
      session,
      state,
      node,
      entry: cardGrid,
      spec: null,
      issues: [],
      schema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Section title' },
        },
      },
      upgradeLine: null,
      ssrToggle: createElement('div'),
      autoBind: createElement('div'),
      anchorDraft: undefined,
      catalogLoading: false,
      catalogError: false,
      hostKnown: true,
    }));

    expect(html).toContain('data-test-id="schema-settings-form"');
    expect(html).not.toContain('data-form-loading');
  });

  it('clears data-form-loading and shows a diagnostic error instead of an eternal spinner when catalog entry is missing after load', () => {
    const doc = makeDoc('@mosetta/docs@0.0.15/removedBlock');
    const state = makeState(doc, 'card-1');
    const node = doc.children[0];
    const session = {} as EditingSession;

    const loadingHtml = renderToStaticMarkup(createElement(SelectedBlockSettings, {
      session,
      state,
      node,
      entry: undefined,
      spec: null,
      issues: [],
      schema: undefined,
      upgradeLine: null,
      ssrToggle: createElement('div'),
      autoBind: createElement('div'),
      anchorDraft: undefined,
      catalogLoading: true,
      catalogError: false,
      hostKnown: true,
    }));
    expect(loadingHtml).toContain('data-form-loading');

    const missingHtml = renderToStaticMarkup(createElement(SelectedBlockSettings, {
      session,
      state,
      node,
      entry: undefined,
      spec: null,
      issues: [],
      schema: undefined,
      upgradeLine: null,
      ssrToggle: createElement('div'),
      autoBind: createElement('div'),
      anchorDraft: undefined,
      catalogLoading: false,
      catalogError: false,
      hostKnown: true,
    }));
    expect(missingHtml).not.toContain('data-form-loading');
    expect(missingHtml).toContain('data-settings-failed="@mosetta/docs@0.0.15/removedBlock"');
    expect(missingHtml).toContain('data-host-failed');
    expect(missingHtml).toContain('not found in the tile catalog');

    const errorHtml = renderToStaticMarkup(createElement(SelectedBlockSettings, {
      session,
      state,
      node,
      entry: undefined,
      spec: null,
      issues: [],
      schema: undefined,
      upgradeLine: null,
      ssrToggle: createElement('div'),
      autoBind: createElement('div'),
      anchorDraft: undefined,
      catalogLoading: false,
      catalogError: true,
      hostKnown: true,
    }));
    expect(errorHtml).not.toContain('data-form-loading');
    expect(errorHtml).toContain('Could not load the tile catalog');
  });

  it('clears data-form-loading in PrefabPartSettingsView when entry is missing after catalog load', () => {
    const doc = makeDoc('@mosetta/docs@0.0.15/removedBlock');
    const state = makeState(doc, 'card-1');
    const partNode = doc.children[0];
    const session = {} as EditingSession;
    const di = makeDi();

    const html = renderToStaticMarkup(createElement(ProvideDi, { di }, createElement(PrefabPartSettingsView, {
      session,
      state,
      part: {
        owner: { id: 'owner-1', reference: '@site/prefab@live/card/prefab', settings: {}, children: [] },
        prefab: { name: 'card', reference: '@site/prefab@live/card/prefab', doc: { id: 'p-root', reference: '@mosetta/editor@0.0.107/page', children: [partNode] }, openFields: [] },
        node: partNode,
      } as unknown as Parameters<typeof PrefabPartSettingsView>[0]['part'],
      entry: undefined,
      spec: null,
      anchorDraft: undefined,
      catalogLoading: false,
      catalogError: false,
      hostKnown: true,
    })));

    expect(html).not.toContain('data-form-loading');
    expect(html).toContain('data-host-failed');
  });

  it('clears data-form-loading in HostedForm when mount spec is unavailable after host description settles', () => {
    const doc = makeDoc('@mosetta/ui-kit-react@0.0.10/heading');
    const state = makeState(doc, 'card-1');
    const node = doc.children[0];
    const session = {} as EditingSession;
    const di = makeDi();

    const html = renderToStaticMarkup(createElement(ProvideDi, { di }, createElement(HostedForm, {
      session,
      state,
      node,
      spec: null,
      header: null,
      hostKnown: true,
    })));

    expect(html).not.toContain('data-form-loading');
    expect(html).toContain('data-host-failed');
  });
});
