import { ServerActionToken } from '@mosetta/server-action/core';
import { DATABASE_TOKEN, DiInject, DiServerAction, ServerAction, defineServerSide } from '@mosetta/server-action/server';
import type { ICreateSchema, IDatabase, IServerActionPayload } from '@mosetta/server-action/server';

interface IInput {
  i: number;
}

interface IProduct {
  id: number;
  price: number;
  name: string;
}

interface IPointResult {
  product: IProduct | null;
  dbMs: number;
}

const noOp = new ServerActionToken<IInput, IInput>({ actionName: 'noOp' });
const point = new ServerActionToken<IInput, IPointResult>({ actionName: 'point' });

@DiServerAction(noOp, { readOnly: true })
class NoOp extends ServerAction<IInput, IInput> {
  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ i: builder.number().int().nonnegative() }).strict();
  }

  async action({ input }: IServerActionPayload<IInput>) {
    return input;
  }
}

@DiServerAction(point, { readOnly: true, capabilities: ['database.read'] })
class Point extends ServerAction<IInput, IPointResult> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ i: builder.number().int().nonnegative() }).strict();
  }

  async action({ input }: IServerActionPayload<IInput>) {
    const start = Date.now();
    const product = await this.db.prepare('SELECT id, name, price FROM products WHERE id=?')
      .bind(1 + input.i % 4096).first<IProduct>();
    return { product, dbMs: Date.now() - start };
  }
}

export default defineServerSide({ services: [NoOp, Point] });
