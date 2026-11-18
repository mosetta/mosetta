import { describe, expect, it } from 'vitest';
import { graphOf } from '../../server/src/scriptEntries';
import { actionLineInstruction } from '../../server/src/siteComposition';
import { ISOLATE_ENTRY_MODULE, storesFromSingleOrigin } from '../../router/src/core/core';
import { StoreConnectors } from '../../stores/src/stores';
import { StoreResolver, sriOf } from '../../server/src/factory/shared';
import { LineRunner } from '../../server/src/factory/lineRunner';
import { SiteKnowledge } from '../../server/src/factory/siteKnowledge';
const id = '_ns_mosetta-editor_t_server_n_memory_v_0_0_84';
describe('the routed source and materialized personal monolith share one catalogue integrity', () => {
  it('pins the routed private reference before invocation admission and reports integrity mismatch502 without executing other bytes', async () => {
    const integrity = await sriOf('operator approved monolith');
    const line = actionLineInstruction('/api/server-action/' + id + '/listConversations', [], [], [], {
      entities: [], catalog: {}, graph: graphOf({}), sources: [{ key: 'primary', publicBase: 'https://trusted.test/' }], privateTileHostOf: new Map([[id, 'primary']]), privateCatalog: { [id]: { id, reference: {}, dependencies: [], integrity } },
    });
    if (line instanceof Response) throw new Error('Expected a routed private action');
    expect(line.modules[ISOLATE_ENTRY_MODULE].integrity).toBe(integrity);
    const fetchImpl: typeof fetch = (input) => {
      const missing = String(input instanceof Request ? input.url : input).includes('.json');
      return Promise.resolve(new Response(missing ? null : 'unapproved replacement bytes', { status: missing ? 404 : 200 }));
    };
    const resolver = new StoreResolver(new StoreConnectors([{ name: 'private', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://trusted.test/private/' } }], fetchImpl),
      storesFromSingleOrigin('https://trusted.test/'), fetchImpl);
    const runner = new LineRunner(null, 'test', fetchImpl, null, new SiteKnowledge());
    const response = await runner.compose(line, resolver, 'same');
    if (!(response instanceof Response)) throw new Error('Unapproved code reached composition');
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: 'INTEGRITY_MISMATCH' } });
  });
});
