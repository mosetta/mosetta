import { ServerActionToken } from '@mosetta/server-action/core';
import { DATABASE_TOKEN, DiInject, DiServerAction, ServerAction, defineServerSide } from '@mosetta/server-action/server';
import type { ICreateSchema, IDatabase, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { catalogToken } from './perfCatalogCommon';
import type { ICatalog, IProduct } from './perfCatalogCommon';

@DiServerAction(catalogToken, { readOnly: true, capabilities: ['database.read'] })
class ListCatalog extends ServerAction<{ i: number }, ICatalog> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ i: builder.number().int().nonnegative() }).strict();
  }

  async action({ input }: IServerActionPayload<{ i: number }>) {
    const start = Date.now();
    const { results } = await this.db.prepare(`
      SELECT p.id, c.catalog, p.name, p.price, p.stock, SUM(l.qty) AS sold
      FROM products p JOIN categories c ON c.id=p.category
      JOIN lines l ON l.product=p.id
      WHERE c.id=? GROUP BY p.id ORDER BY p.id LIMIT 20
    `).bind(input.i % 32).all<IProduct>();
    return { products: results, dbMs: Date.now() - start };
  }
}

const markers = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'] as const;

interface ICommand {
  op: 'seed' | 'order' | 'receipt';
  marker: typeof markers[number];
  i: number;
  hot: boolean;
}

interface IReceipt {
  catalog: string;
  product: number;
  qty: number;
  price: number;
  stock: number;
  sold: number;
}

interface IAnswer {
  ok: boolean;
  dbMs: number;
  lines?: IReceipt[];
}

const commandToken = new ServerActionToken<ICommand, IAnswer>({ actionName: 'catalogOrder' });

@DiServerAction(commandToken, { capabilities: ['database.write'] })
class CatalogOrder extends ServerAction<ICommand, IAnswer> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) {
    super();
  }

  authorize({ caller }: IServerActionAccess<ICommand>) {
    return caller?.id === '__LEASED_OWNER__';
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      op: builder.enum(['seed', 'order', 'receipt']),
      marker: builder.enum(markers),
      i: builder.number().int().nonnegative(),
      hot: builder.boolean(),
    }).strict();
  }

  private async seed(marker: typeof markers[number]) {
    // Each product starts with one prior sale. Negative order ids are reserved for this history.
    await this.db.migrate([{ name: 'catalog-v1', sql: `
      CREATE TABLE categories(id INTEGER PRIMARY KEY, catalog TEXT NOT NULL);
      CREATE TABLE products(id INTEGER PRIMARY KEY, category INTEGER REFERENCES categories(id),
        name TEXT NOT NULL, price INTEGER NOT NULL, stock INTEGER NOT NULL CHECK(stock>=0));
      CREATE INDEX products_category ON products(category);
      CREATE TABLE orders(id INTEGER PRIMARY KEY, customer INTEGER NOT NULL);
      CREATE TABLE lines(order_id INTEGER REFERENCES orders(id), product INTEGER REFERENCES products(id),
        qty INTEGER NOT NULL, PRIMARY KEY(order_id, product));
      CREATE INDEX lines_product ON lines(product);
      WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<31)
        INSERT INTO categories SELECT n, 'Catalog-${marker}' FROM seq;
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<4096)
        INSERT INTO products SELECT n, (n-1)%32, 'Item-${marker}-'||n, 100+n*17%10000, 999999 FROM seq;
      INSERT INTO orders SELECT -id, id%512 FROM products;
      INSERT INTO lines SELECT -id, id, 1 FROM products;
    ` }]);
  }

  async action({ input }: IServerActionPayload<ICommand>): Promise<IAnswer> {
    const start = Date.now();
    const { op, marker, i, hot } = input;
    if (op === 'seed') {
      await this.seed(marker);
    } else if (op === 'order') {
      const first = hot ? 1 : 1 + i % 4096;
      const second = first % 4096 + 1;
      await this.db.batch([
        this.db.prepare('INSERT INTO orders VALUES(?,?)').bind(i, i % 512),
        this.db.prepare('INSERT INTO lines VALUES(?,?,1),(?,?,2)').bind(i, first, i, second),
        this.db.prepare('UPDATE products SET stock=stock-CASE WHEN id=? THEN 1 ELSE 2 END WHERE id IN (?,?)')
          .bind(first, first, second),
      ]);
    } else {
      // Read the committed order and inventory in the same SQL snapshot even under contention.
      const { results } = await this.db.prepare(`
        SELECT c.catalog, l.product, l.qty, p.price, p.stock,
          (SELECT SUM(s.qty) FROM lines s WHERE s.product=p.id) AS sold
        FROM orders o JOIN lines l ON l.order_id=o.id JOIN products p ON p.id=l.product
        JOIN categories c ON c.id=p.category WHERE o.id=? AND o.customer=? ORDER BY l.qty
      `).bind(i, i % 512).all<IReceipt>();
      return { ok: true, lines: results, dbMs: Date.now() - start };
    }
    return { ok: true, dbMs: Date.now() - start };
  }
}

export default defineServerSide({ services: [ListCatalog, CatalogOrder] });
