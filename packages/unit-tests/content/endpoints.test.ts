// An ADDRESS is a page document that carries `endpoint`: what the runner serves of it is kept in
// the roots file. What is pinned: a handler address names a server module and a handler; an MCP
// address's tools are its children naming actions of server modules; the host's own routes are no
// address's; the roots file keeps an address and reads it back, a page's entry composes no module
// of it.
import { describe, expect, it } from 'vitest';
import { endpointEntryOf, isReservedRoute, MCP_ENDPOINT_REFERENCE } from '../../content/src/endpoints';
import { endpointsOfRoots, parseRoots, referencesOfRoots, rootsEntryOf, withRootsEntry, EMPTY_ROOTS } from '../../content/src/roots';

const ORDERS = '_ns_shop_t_server_n_orders_v_1_2_0';

const mcp = {
  id: 'mcp',
  reference: MCP_ENDPOINT_REFERENCE,
  pattern: '/mcp',
  endpoint: { kind: 'mcp' },
  settings: { title: 'Shop' },
  children: [
    { id: 't1', reference: ORDERS, settings: { action: 'list', name: 'recent_orders' }, children: [] },
    { id: 'bad', reference: '_ns_shop_t_component_n_card_v_1', settings: { action: 'x' }, children: [] },
    { id: 'none', reference: ORDERS, settings: {}, children: [] },
  ],
};

describe('an address of the site', () => {
  it('an MCP address: its tools are the children naming an action of a server module', () => {
    expect(endpointEntryOf(mcp)).toEqual({ pattern: '/mcp', kind: 'mcp', settings: { title: 'Shop' }, tools: [{ id: 't1', module: ORDERS, action: 'list', name: 'recent_orders' }] });
  });

  it('a handler address: a server module and one of its handlers — or it cannot be served', () => {
    const hook = { id: 'h', reference: ORDERS, pattern: '/hooks/stripe', endpoint: { kind: 'handler', handler: 'stripeHook' }, children: [] };
    expect(endpointEntryOf(hook)).toEqual({ pattern: '/hooks/stripe', kind: 'handler', module: ORDERS, handler: 'stripeHook' });
    expect(endpointEntryOf({ ...hook, reference: '_ns_shop_t_component_n_card_v_1' })).toBeNull();
    expect(endpointEntryOf({ ...hook, endpoint: { kind: 'handler' } })).toBeNull();
    expect(endpointEntryOf({ id: 'p', reference: '_ns_ui_t_component_n_root_v_1', pattern: '/', children: [] }), 'a page').toBeNull();
  });

  it('the host\'s own routes are no address\'s', () => {
    expect(isReservedRoute('/__mosetta__/oauth/token')).toBe(true);
    expect(isReservedRoute('/api/server-action/x/y')).toBe(true);
    expect(isReservedRoute('/api/orders')).toBe(false);
    expect(endpointEntryOf({ ...mcp, pattern: '/__mosetta__/mcp' })).toBeNull();
  });

  it('the roots file keeps an address and reads it back; the site composes nothing of it', () => {
    const entry = rootsEntryOf('pages', mcp);
    expect(entry).toEqual({ refs: [], endpoint: endpointEntryOf(mcp) });
    const file = parseRoots(JSON.parse(JSON.stringify(withRootsEntry(EMPTY_ROOTS, 'pages', 'mcp', entry))));
    expect(endpointsOfRoots(file)).toEqual([{ name: 'mcp', entry: endpointEntryOf(mcp) }]);
    expect(referencesOfRoots(file)).toEqual([]);
  });
});
