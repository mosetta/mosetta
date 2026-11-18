import { defineServerSide, DiInject, DiServerAction, DiServerStreamAction, ServerAction, ServerStreamAction, SITE_TOKEN, REQUEST_TOKEN, DATABASE_TOKEN } from '@mosetta/server-action/server';
import type { ICreateSchema, IServerActionAccess, IServerStreamPayload, IServerActionPayload, IDatabase } from '@mosetta/server-action/server';
import { ServerActionToken, ServerActionStreamToken, JsonServerSerializer } from '@mosetta/server-action/core';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { HostProjectMemory } from '@mosetta/content';
import type { IProjectMemoryTarget } from '@mosetta/content';

let calls = 0;
class BodyOrEmpty extends JsonServerSerializer {
  override parse(request: Request): Promise<object> {
    return request.method === 'GET' ? Promise.resolve({}) : super.parse(request);
  }
}

@DiServerAction(new ServerActionToken<{}, object>({ actionName: 'inspect', serverModuleName: 'probe' }))
class Inspect extends ServerAction<{}, object> {
  override customSerializer() {
    return new BodyOrEmpty();
  }

  constructor(@DiInject(REQUEST_TOKEN) private readonly request: Request, @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize({ caller }: IServerActionAccess<{}>) {
    return caller !== null;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({}).strict();
  }

  async action() {
    const notes = await new HostProjectMemory(this.site).readNotes();
    return { calls: ++calls, authorization: this.request.headers.get('authorization'), cookie: this.request.headers.get('cookie'),
      signingQuery: [...new URL(this.request.url).searchParams.keys()].filter((key) => key.toLowerCase().startsWith('x-amz-')),
      headers: [...this.request.headers.keys()], notes };
  }
}
type TWait = { target: IProjectMemoryTarget; rev: number; text: string };
@DiServerStreamAction(new ServerActionStreamToken<TWait, object>({ actionName: 'waitSave', serverModuleName: 'probe' }))
class WaitSave extends ServerStreamAction<TWait, object> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize({ caller }: IServerActionAccess<TWait>) {
    return caller !== null;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ target: builder.object({ resourceId: builder.string(), incarnation: builder.string(), accessVersion: builder.number().int().positive() }).strict(), rev: builder.number().int().positive(), text: builder.string() }).strict();
  }

  async stream({ input, emit }: IServerStreamPayload<TWait, object>) {
    emit({ phase: 'started' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    emit(await new HostProjectMemory(this.site).saveNotes(input));
  }
}
@DiServerAction(new ServerActionToken<{ seed: boolean }, object>({ actionName: 'business', serverModuleName: 'probe' }))
class Business extends ServerAction<{ seed: boolean }, object> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly database: IDatabase) {
    super();
  }

  authorize({ caller }: IServerActionAccess<{ seed: boolean }>) {
    return caller !== null;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ seed: builder.boolean() }).strict();
  }

  async action({ input }: IServerActionPayload<{ seed: boolean }>) {
    if (input.seed) {
      await this.database.prepare('CREATE TABLE IF NOT EXISTS local_business (id INTEGER PRIMARY KEY,value TEXT NOT NULL)').run();
      await this.database.prepare('INSERT OR IGNORE INTO local_business VALUES(1,?)').bind('Conserved native business').run();
    }
    return { row: await this.database.prepare('SELECT value FROM local_business WHERE id=1').first() };
  }
}
@DiServerAction(new ServerActionToken<{}, object>({ actionName: 'createOnGet', serverModuleName: 'probe' }))
class GetCreate extends ServerAction<{}, object> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  override customSerializer() {
    return new BodyOrEmpty();
  }

  authorize({ caller }: IServerActionAccess<{}>) {
    return caller !== null;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({}).strict();
  }

  action() {
    return new HostProjectMemory(this.site).createNotes({ scopeId: 'common', text: 'Cross-site SDK mutation' });
  }
}
export default defineServerSide({ services: [Inspect, WaitSave, Business, GetCreate] });
