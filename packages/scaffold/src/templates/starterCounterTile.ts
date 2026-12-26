/** Renders the SQLite-backed `counter` tile files for the `starter` project template. */
export class StarterCounterTile {
  static populate(files: Map<string, string>): void {
    files.set('tiles/counter/counterCommon.ts', StarterCounterTile.renderCommon());
    files.set('tiles/counter/counter.settings.ts', StarterCounterTile.renderSettings());
    files.set('tiles/counter/counter.server.ts', StarterCounterTile.renderServer());
    files.set('tiles/counter/counter.component.tsx', StarterCounterTile.renderComponent());
    files.set('tiles/counter/counter.styles.css', StarterCounterTile.renderStyles());
  }

  private static renderCommon(): string {
    return `import { ServerActionToken } from '@mosetta/server-action/core';

export interface ICounterReadInput {
  readonly key: string;
}

export interface ICounterBumpInput {
  readonly key: string;
  readonly step?: number;
}

export interface ICounterValue {
  readonly key: string;
  readonly count: number;
}

export const readCountToken = new ServerActionToken<ICounterReadInput, ICounterValue>({
  actionName: 'read',
  tags: ['counter'],
});

export const bumpCountToken = new ServerActionToken<ICounterBumpInput, ICounterValue>({
  actionName: 'bump',
  invalidates: ['counter'],
});
`;
  }

  private static renderSettings(): string {
    return `import { bindable, settingsOf, z } from '@mosetta/settings';

export interface ICounterSettings {
  readonly label: string;
  readonly counterKey: string;
}

export const settings = settingsOf<ICounterSettings>()(z.object({
  label: bindable(z.string().describe('Label shown beside the counter value')),
  counterKey: z.string().min(1).describe('Database key identifying this counter'),
}).describe('Interactive server-backed counter persisted in SQLite'));
`;
  }

  private static renderServer(): string {
    return `${StarterCounterTile.renderServerHeader()}\n${StarterCounterTile.renderServerActions()}`;
  }

  private static renderServerHeader(): string {
    return `import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  ServerAction,
} from '@mosetta/server-action/server';
import type {
  ICreateSchema,
  IDatabase,
  IMigration,
  IServerActionAccess,
  IServerActionPayload,
} from '@mosetta/server-action/server';
import { bumpCountToken, readCountToken } from './counterCommon';
import type { ICounterBumpInput, ICounterReadInput, ICounterValue } from './counterCommon';

const MIGRATIONS: readonly IMigration[] = [
  {
    name: '001_counters',
    sql: 'CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0)',
  },
];`;
  }

  private static renderServerActions(): string {
    return `
@DiServerAction(readCountToken, { description: 'Read the current counter value', readOnly: true, capabilities: ['database.write'] })
class ReadCounterAction extends ServerAction<ICounterReadInput, ICounterValue> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly database: IDatabase) {
    super();
  }

  authorize(_access: IServerActionAccess<ICounterReadInput>) {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ key: builder.string().min(1).max(64) });
  }

  async action({ input }: IServerActionPayload<ICounterReadInput>): Promise<ICounterValue> {
    await this.database.migrate(MIGRATIONS);
    const row = await this.database
      .prepare('SELECT count FROM counters WHERE key = ?')
      .bind(input.key)
      .first<{ count: number }>();
    return { key: input.key, count: row?.count ?? 0 };
  }
}

@DiServerAction(bumpCountToken, { description: 'Increment the counter value', capabilities: ['database.write'] })
class BumpCounterAction extends ServerAction<ICounterBumpInput, ICounterValue> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly database: IDatabase) {
    super();
  }

  authorize(_access: IServerActionAccess<ICounterBumpInput>) {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      key: builder.string().min(1).max(64),
      step: builder.number().int().min(1).max(10).optional(),
    });
  }

  async action({ input }: IServerActionPayload<ICounterBumpInput>): Promise<ICounterValue> {
    await this.database.migrate(MIGRATIONS);
    const step = input.step ?? 1;
    const row = await this.database
      .prepare('INSERT INTO counters (key, count) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET count = count + excluded.count RETURNING count')
      .bind(input.key, step)
      .first<{ count: number }>();
    return { key: input.key, count: row?.count ?? step };
  }
}

export default defineServerSide({ services: [ReadCounterAction, BumpCounterAction] });
`;
  }

  private static renderComponent(): string {
    return `import { defineComponentSide, useSettings } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import { bumpCountToken, readCountToken } from './counterCommon';
import type { ICounterSettings } from './counter.settings';
import './counter.styles.css';

export default defineComponentSide<ICounterSettings>({
  Component() {
    const { label, counterKey } = useSettings<ICounterSettings>();
    const current = useServerAction({
      token: readCountToken,
      input: { key: counterKey },
      start: EServerActionStart.START_FROM_SERVER,
    });
    const bump = useServerAction({
      token: bumpCountToken,
      start: EServerActionStart.START_MANUAL,
    });
    const value = bump.isSuccess()
      ? bump.serverData.count
      : current.isSuccess()
        ? current.serverData.count
        : 0;

    return (
      <section className="counter">
        <div className="counter__row">
          <span className="counter__label">{label}</span>
          <strong className="counter__value">{current.isLoading() ? '...' : value}</strong>
          <button type="button"
                  className="counter__button"
                  disabled={bump.isLoading()}
                  onClick={() => bump.start?.({ key: counterKey, step: 1 })}>
            {bump.isLoading() ? 'Saving...' : '+1'}
          </button>
        </div>
      </section>
    );
  },
  bindable: { label: 'text' },
  defaultSettings() {
    return { label: 'Visits', counterKey: 'home' };
  },
});
`;
  }

  private static renderStyles(): string {
    return `.counter {
  max-width: 48rem;
  margin: 0 auto;
  padding: 0 1.5rem;
  font-family: system-ui, -apple-system, sans-serif;
}

.counter__row {
  display: inline-flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.75rem 1rem;
  border: 1px solid light-dark(#e2e8f0, #253044);
  border-radius: 0.75rem;
  background: light-dark(#f8fafc, #111827);
}

.counter__label {
  color: light-dark(#475569, #94a3b8);
}

.counter__value {
  min-width: 2rem;
  text-align: center;
  color: light-dark(#0f172a, #f1f5f9);
}

.counter__button {
  padding: 0.375rem 0.75rem;
  border: 0;
  border-radius: 0.375rem;
  background: light-dark(#0f172a, #3b82f6);
  color: #ffffff;
  font: inherit;
  cursor: pointer;
}
`;
  }
}
