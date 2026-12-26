import {
  DATABASE_TOKEN,
  DiInject,
  DiServerAction,
  defineServerSide,
  ICreateSchema,
  IDatabase,
  IServerActionPayload,
  ServerAction,
} from '@mosetta/server-action/server';
import { ledgerToken } from './ledgerCommon';
import type { ILedgerAnswer, ILedgerInput } from './ledgerCommon';

// A module that keeps a table in the project's own database — what the host grants this action.
@DiServerAction(ledgerToken, { capabilities: ['database.write'] })
class LedgerAction extends ServerAction<ILedgerInput, ILedgerAnswer> {
  constructor(
    @DiInject(DATABASE_TOKEN)
    private readonly db: IDatabase,
  ) {
    super();
  }

  authorize() {
    return true; // a test fixture: anyone
  }

  async action({ input }: IServerActionPayload<ILedgerInput>): Promise<ILedgerAnswer> {
    await this.db.exec('CREATE TABLE IF NOT EXISTS tally (name TEXT PRIMARY KEY, count INTEGER NOT NULL)');
    if (input.op === 'tally') {
      const tallied = this.db.prepare('INSERT INTO tally (name, count) VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET count = count + 1 RETURNING count').bind(input.name);
      const { results, meta } = await tallied.all<{ count: number }>();
      return { count: results[0]?.count ?? 0, changes: meta.changes, rowsWritten: meta.rows_written };
    }
    if (input.op === 'rollback') {
      // two rows of one name: the second breaks the key, and the first must go with it
      const insert = this.db.prepare('INSERT INTO tally (name, count) VALUES (?, 1)').bind(input.name);
      try {
        await this.db.batch([insert, insert]);
        return { failed: false };
      } catch (e) {
        return { failed: true, message: String((e as Error).message ?? e) };
      }
    }
    const n = await this.db.prepare('SELECT count(*) AS n FROM tally WHERE name = ?').bind(input.name).first<number>('n');
    const raw = await this.db.prepare('SELECT name, count FROM tally WHERE name = ?').bind(input.name).raw<unknown[]>({ columnNames: true });
    return { n: n ?? 0, raw };
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ op: builder.enum(['tally', 'rollback', 'rows']), name: builder.string().min(1) });
  }
}

export default defineServerSide({ services: [LedgerAction] });
