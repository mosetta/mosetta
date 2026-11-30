import {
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
import { listOrdersToken, submitOrderToken } from './cartCheckoutCommon';
import type {
  IListOrdersInput,
  IListOrdersOutput,
  IOrderLineItem,
  IOrderRecord,
  ISubmitOrderInput,
} from './cartCheckoutCommon';

interface IMerchOrderRow {
  readonly id: string;
  readonly customer_name: string;
  readonly customer_email: string;
  readonly note: string;
  readonly items_json: string;
  readonly total_cents: number;
  readonly currency: string;
  readonly created_at: string;
}

const MIGRATIONS: readonly IMigration[] = [
  {
    name: '001_merch_orders',
    sql: [
      'CREATE TABLE IF NOT EXISTS merch_orders (',
      '  id TEXT PRIMARY KEY,',
      '  customer_name TEXT NOT NULL,',
      '  customer_email TEXT NOT NULL,',
      '  note TEXT NOT NULL DEFAULT \'\',',
      '  items_json TEXT NOT NULL,',
      '  total_cents INTEGER NOT NULL,',
      '  currency TEXT NOT NULL DEFAULT \'USD\',',
      '  created_at TEXT NOT NULL',
      ')',
    ].join('\n'),
  },
];

function parseItemsJson(raw: string): IOrderLineItem[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is IOrderLineItem => {
      if (!entry || typeof entry !== 'object') return false;
      const item = entry as Record<string, unknown>;
      return typeof item.productId === 'string'
        && typeof item.name === 'string'
        && typeof item.priceCents === 'number'
        && typeof item.quantity === 'number';
    });
  } catch {
    return [];
  }
}

@DiServerAction(submitOrderToken, { description: 'Persist a merch order into the site SQLite database' })
class SubmitOrderAction extends ServerAction<ISubmitOrderInput, IOrderRecord> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly database: IDatabase) {
    super();
  }

  authorize(_access: IServerActionAccess<ISubmitOrderInput>) {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      customerName: builder.string().trim().min(1).max(120),
      customerEmail: builder.string().trim().email().max(160),
      note: builder.string().max(400).optional(),
      currency: builder.string().trim().min(1).max(8),
      items: builder.array(builder.object({
        productId: builder.string().min(1).max(80),
        name: builder.string().min(1).max(140),
        priceCents: builder.number().int().min(0),
        quantity: builder.number().int().min(1).max(99),
      })).min(1).max(50),
    });
  }

  async action({ input }: IServerActionPayload<ISubmitOrderInput>): Promise<IOrderRecord> {
    await this.database.migrate(MIGRATIONS);

    const id = `ord_${crypto.randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const note = (input.note ?? '').trim();
    const currency = input.currency.trim().toUpperCase() || 'USD';
    const totalCents = input.items.reduce((sum, item) => sum + item.priceCents * item.quantity, 0);
    const itemsJson = JSON.stringify(input.items);

    await this.database
      .prepare(
        'INSERT INTO merch_orders (id, customer_name, customer_email, note, items_json, total_cents, currency, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, input.customerName.trim(), input.customerEmail.trim(), note, itemsJson, totalCents, currency, createdAt)
      .run();

    return {
      id,
      customerName: input.customerName.trim(),
      customerEmail: input.customerEmail.trim(),
      note,
      currency,
      totalCents,
      items: input.items,
      createdAt,
      mode: 'server',
    };
  }
}

@DiServerAction(listOrdersToken, { description: 'List recent merch orders from the site SQLite database', readOnly: true })
class ListOrdersAction extends ServerAction<IListOrdersInput, IListOrdersOutput> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly database: IDatabase) {
    super();
  }

  authorize(_access: IServerActionAccess<IListOrdersInput>) {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      limit: builder.number().int().min(1).max(50).optional(),
    });
  }

  async action({ input }: IServerActionPayload<IListOrdersInput>): Promise<IListOrdersOutput> {
    await this.database.migrate(MIGRATIONS);

    const limit = input.limit ?? 10;
    const result = await this.database
      .prepare(
        'SELECT id, customer_name, customer_email, note, items_json, total_cents, currency, created_at FROM merch_orders ORDER BY created_at DESC LIMIT ?',
      )
      .bind(limit)
      .all<IMerchOrderRow>();

    const orders: IOrderRecord[] = result.results.map((row) => ({
      id: row.id,
      customerName: row.customer_name,
      customerEmail: row.customer_email,
      note: row.note,
      currency: row.currency,
      totalCents: row.total_cents,
      items: parseItemsJson(row.items_json),
      createdAt: row.created_at,
      mode: 'server',
    }));

    return { orders };
  }
}

export default defineServerSide({
  services: [SubmitOrderAction, ListOrdersAction],
});
