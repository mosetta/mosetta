import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import {
  defineComponentSide,
  useChildren,
  useIsPreviewMode,
  useRouteParam,
  useSettings,
} from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart, ServerActionToken } from '@mosetta/server-action/core';
import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  ServerAction,
} from '@mosetta/server-action/server';
import type { ICreateSchema, IDatabase, IServerActionPayload } from '@mosetta/server-action/server';
import { createActionTestEnv, renderTile } from '../src/testing';

interface ICounterSettings {
  readonly label: string;
  readonly counterKey: string;
}

const readToken = new ServerActionToken<{ readonly key: string }, { readonly count: number }>({
  actionName: 'read',
  tags: ['counter'],
});

const bumpToken = new ServerActionToken<{ readonly key: string; readonly step: number }, { readonly count: number }>({
  actionName: 'bump',
  invalidates: ['counter'],
});

const childBadgeTile = defineComponentSide<{ readonly badge: string }>({
  Component() {
    const { badge } = useSettings<{ readonly badge: string }>();
    return createElement('span', { className: 'child-badge' }, badge);
  },
  defaultSettings: () => ({ badge: 'default-badge' }),
});

const counterTile = defineComponentSide<ICounterSettings>({
  Component() {
    const { label, counterKey } = useSettings<ICounterSettings>();
    const children = useChildren({});
    const slug = useRouteParam('slug');
    const preview = useIsPreviewMode();
    const current = useServerAction({
      token: readToken,
      input: { key: counterKey },
      start: EServerActionStart.START_FROM_SERVER,
    });
    const bump = useServerAction({
      token: bumpToken,
      start: EServerActionStart.START_MANUAL,
    });
    const count = bump.isSuccess()
      ? bump.serverData.count
      : current.isSuccess()
        ? current.serverData.count
        : 0;

    return createElement(
      'section',
      { 'data-preview': preview ? 'yes' : 'no', 'data-slug': slug ?? '' },
      createElement('span', { className: 'label' }, label),
      createElement('strong', { className: 'value' }, current.isError() ? 'ERR' : String(count)),
      createElement(
        'button',
        {
          type: 'button',
          onClick: () => {
            void bump.start?.({ key: counterKey, step: 1 });
          },
        },
        '+1',
      ),
      createElement('div', { className: 'slot' }, children),
    );
  },
  defaultSettings: () => ({ label: 'Visits', counterKey: 'home' }),
});

@DiServerAction(readToken, { description: 'Read counter', readOnly: true })
class ReadAction extends ServerAction<{ readonly key: string }, { readonly count: number }> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ key: builder.string().min(1) });
  }

  async action({ input }: IServerActionPayload<{ readonly key: string }>) {
    await this.db.exec('CREATE TABLE IF NOT EXISTS c (key TEXT PRIMARY KEY, count INTEGER NOT NULL)');
    const row = await this.db.prepare('SELECT count FROM c WHERE key = ?').bind(input.key).first<{ count: number }>();
    return { count: row?.count ?? 0 };
  }
}

@DiServerAction(bumpToken, { description: 'Bump counter' })
class BumpAction extends ServerAction<{ readonly key: string; readonly step: number }, { readonly count: number }> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ key: builder.string().min(1), step: builder.number().int().min(1) });
  }

  async action({ input }: IServerActionPayload<{ readonly key: string; readonly step: number }>) {
    await this.db.exec('CREATE TABLE IF NOT EXISTS c (key TEXT PRIMARY KEY, count INTEGER NOT NULL)');
    const row = await this.db
      .prepare('INSERT INTO c (key, count) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET count = count + excluded.count RETURNING count')
      .bind(input.key, input.step)
      .first<{ count: number }>();
    return { count: row?.count ?? input.step };
  }
}

const counterServer = defineServerSide({ services: [ReadAction, BumpAction] });

describe('@mosetta/testing renderTile', () => {
  it('renders settings, children, route params, rerender, and mocked ServerActions', async () => {
    let total = 5;
    const view = await renderTile(counterTile, {
      settings: { label: 'Clicks' },
      route: { pattern: '/items/{slug}', params: { slug: 'demo' }, query: {} },
      children: [{ tile: childBadgeTile, settings: { badge: 'New' } }],
      actions: {
        read: () => ({ count: total }),
        bump: (input) => {
          total += (input as { step: number }).step;
          return { count: total };
        },
      },
    });

    try {
      expect(view.query('.label')?.textContent).toBe('Clicks');
      expect(view.query('.value')?.textContent).toBe('5');
      expect(view.query('.child-badge')?.textContent).toBe('New');
      expect(view.query('section')?.getAttribute('data-preview')).toBe('no');
      expect(view.query('section')?.getAttribute('data-slug')).toBe('demo');

      await view.click('button');
      expect(view.query('.value')?.textContent).toBe('6');
      expect(view.actionCalls.map((c) => c.actionName)).toEqual(['read', 'bump', 'read']);

      await view.rerender({ label: 'Updated' });
      expect(view.query('.label')?.textContent).toBe('Updated');
    } finally {
      await view.unmount();
    }

    await using preview = await renderTile(counterTile, {
      settings: { label: 'Preview Clicks' },
      previewMode: true,
      actions: { read: () => ({ count: 99 }) },
    });
    expect(preview.query('section')?.getAttribute('data-preview')).toBe('yes');
    expect(preview.actionCalls).toHaveLength(0);
  });

  it('surfaces controlled ServerAction error results in the component', async () => {
    const view = await renderTile(counterTile, {
      actions: {
        read: { error: { code: 'BOOM', message: 'database down' } },
      },
    });
    try {
      expect(view.query('.value')?.textContent).toBe('ERR');
    } finally {
      await view.unmount();
    }
  });

  it('can wire a real ServerSide module with in-memory SQLite end-to-end', async () => {
    const env = await createActionTestEnv(counterServer);
    const view = await renderTile(counterTile, {
      settings: { label: 'Live', counterKey: 'e2e' },
      serverSide: env,
    });
    try {
      expect(view.query('.value')?.textContent).toBe('0');
      await view.click('button');
      await view.waitFor(() => {
        expect(view.query('.value')?.textContent).toBe('1');
      });
      await view.click('button');
      await view.waitFor(() => {
        expect(view.query('.value')?.textContent).toBe('2');
      });
    } finally {
      await view.unmount();
      env.dispose();
    }
  });
});
