import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import type { IThemeSettings } from '@mosetta/core/internal';
import { DiContainer } from '@mosetta/di';
import {
  DefaultPageManager,
  PAGE_MANAGER_TOKEN,
  PARENT_DI_TOKEN,
  REF_VIEWS_TOKEN,
  TILES_HOLDER_TOKEN,
  MemoryRefViews,
} from '@mosetta/runtime/client';
import type { ITilesHolder } from '@mosetta/runtime/client';
import { ProvideDi } from '../src/hooks/di';
import { ProvideNode, useComponent, useSettings } from '../src/hooks/NodeContext';
import { useTile } from '../src/hooks/useTile';
import { useSettingsDraft } from '../src/hooks/useSettingsDraft';
import { RefValueReader } from '../src/hooks/useResolvedSettings';
import { ThemeControl } from '../src/hooks/useTheme';
import { BlueprintRoot, NODE_ID_ATTRIBUTE, NODE_REF_ATTRIBUTE } from '../src/components/BlueprintNodeRenderer';
import { tileScopeClass } from '../src/utils/tileReference';
import { ReactBindingError } from '../src/errors';

const CARD_REF = '@mosetta/ui-kit-react@1.0.0/card';
const I18N_REF = '@mosetta/i18n-kit@1.0.0/i18n';

describe('Tree rendering and hooks', () => {
  it('renders a blueprint node via BlueprintRoot with scope class, node attribute, and resolved ref settings', () => {
    function Card() {
      const { reference } = useComponent();
      const settings = useSettings<{ title: string }>();
      return createElement('article', { 'data-name': reference.name }, settings.title);
    }

    const i18nModule = {
      Component: () => null,
      provides: {
        name: 'i18n',
        refs: {
          read: (s: { words?: Record<string, string> }, key: string) => s.words?.[key],
          write: (s: { words?: Record<string, string> }, key: string, value: unknown) => ({
            words: { ...s.words, [key]: String(value) },
          }),
        },
      },
    };

    const holder: ITilesHolder = {
      getModule: (ref) => {
        if (ref === CARD_REF) return { reference: ref, module: { Component: Card } };
        if (ref === I18N_REF) return { reference: ref, module: i18nModule };
        return undefined as never;
      },
    };

    const page = {
      id: 'page',
      reference: 'app@1.0.0/root/component',
      pattern: '/',
      ssrRendered: true,
      children: [
        { id: 'i18n', reference: I18N_REF, settings: { words: { greeting: 'Hello World' } }, children: [] },
        { id: 'card-1', reference: CARD_REF, settings: { title: { $ref: 'i18n/greeting' } }, children: [] },
      ],
    };

    const di = new DiContainer();
    di.registerValueOfToken(TILES_HOLDER_TOKEN, holder);
    di.registerValueOfToken(PAGE_MANAGER_TOKEN, new DefaultPageManager(page as never));
    di.registerValueOfToken(REF_VIEWS_TOKEN, new MemoryRefViews());

    const html = renderToStaticMarkup(createElement(BlueprintRoot, { di, moduleTreeNode: page.children[1] }));
    expect(html).toContain(`class="${tileScopeClass(CARD_REF)}"`);
    expect(html).toContain(`${NODE_ID_ATTRIBUTE}="card-1"`);
    expect(html).toContain(`${NODE_REF_ATTRIBUTE}="${CARD_REF}"`);
    expect(html).toContain('data-name="card"');
    expect(html).toContain('Hello World');
  });

  it('throws ReactBindingError from useTile, useComponent without state, and useSettingsDraft without parent draft', () => {
    const holder: ITilesHolder = {
      getModule: (ref) => (ref === 'empty' ? { reference: ref, module: undefined } : (undefined as never)),
    };
    const di = new DiContainer();
    di.registerValueOfToken(TILES_HOLDER_TOKEN, holder);
    di.registerValueOfToken(PARENT_DI_TOKEN, null);

    function MissingTile() {
      useTile('missing');
      return null;
    }

    function EmptyTile() {
      useTile('empty');
      return null;
    }

    function MissingNodeState() {
      useComponent();
      return null;
    }

    function MissingDraft() {
      useSettingsDraft();
      return null;
    }

    const catchRender = (el: ReturnType<typeof createElement>): unknown => {
      try {
        renderToStaticMarkup(el);
        return null;
      } catch (err) {
        return err;
      }
    };

    expect(AppError.isAppError(catchRender(createElement(ProvideDi, { di }, createElement(MissingTile))), 'REACT_TILE_NOT_FOUND')).toBe(true);
    expect(AppError.isAppError(catchRender(createElement(ProvideDi, { di }, createElement(EmptyTile))), 'REACT_TILE_EMPTY')).toBe(true);
    expect(AppError.isAppError(
      catchRender(createElement(ProvideDi, { di }, createElement(ProvideNode, { value: { id: 'ghost' } }, createElement(MissingNodeState)))),
      'REACT_NODE_STATE_MISSING',
    )).toBe(true);
    expect(AppError.isAppError(catchRender(createElement(ProvideDi, { di }, createElement(MissingDraft))), 'REACT_SETTINGS_DRAFT_MISSING')).toBe(true);
  });

  it('RefValueReader degrades safely when a provider adapter throws', () => {
    const holder: ITilesHolder = {
      getModule: () => ({
        reference: I18N_REF,
        module: {
          provides: {
            name: 'i18n',
            refs: {
              read: () => {
                throw new ReactBindingError({ appErrorType: 'REACT_TILE_EMPTY', message: 'broken adapter' });
              },
              write: (s: Record<string, unknown>) => s,
            },
          },
        },
      }),
    };
    const page = {
      id: 'root',
      reference: 'box',
      children: [
        { id: 'p', reference: I18N_REF, settings: {} },
        { id: 'c', reference: CARD_REF, settings: {} },
      ],
    };
    expect(RefValueReader.read({
      page,
      consumerId: 'c',
      ref: { $ref: 'i18n/k1' },
      holder,
      views: {},
      route: null,
    })).toBeUndefined();
  });

  it('ThemeControl manages active theme selection, preview override, and storage denial fallback', () => {
    const settings: IThemeSettings = {
      themes: [
        { id: 'light', label: 'Light', scheme: 'light', variables: {} },
        { id: 'dark', label: 'Dark', scheme: 'dark', variables: {} },
      ],
      defaultTheme: 'light',
      followSystem: true,
      storageKey: 'site',
    };
    const control = new ThemeControl(settings);
    expect(control.snapshot().active).toBe('light');
    expect(control.serverSnapshot().active).toBe('light');

    const attrs = new Map<string, string>();
    const fakeWin = {
      localStorage: {
        getItem: () => {
          throw new Error('storage blocked');
        },
        setItem: () => {
          throw new Error('storage blocked');
        },
        removeItem: () => {
          throw new Error('storage blocked');
        },
      },
      document: {
        documentElement: {
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          removeAttribute: (k: string) => attrs.delete(k),
        },
      },
    } as unknown as Window;

    control.start(fakeWin);
    control.select('dark');
    expect(control.snapshot().active).toBe('dark');
    expect(control.snapshot().chosen).toBe('dark');

    control.preview('light');
    expect(control.snapshot().active).toBe('light');
    control.preview(null);
    expect(control.snapshot().active).toBe('dark');
    control.dispose();
  });
});
