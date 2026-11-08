// An ADDRESS is a page document that carries `endpoint`: a handler of the root's server module, the
// root's settings what the address sets for it. What is pinned: an address names a server module and
// a handler; the host's own routes are no address's; the roots file keeps an address and reads it
// back, and the site composes no module of it.
import { describe, expect, it } from 'vitest';
import { endpointEntryOf, isReservedRoute } from '../../content/src/endpoints';
import { endpointsOfRoots, parseRoots, referencesOfRoots, rootsEntryOf, withRootsEntry, EMPTY_ROOTS } from '../../content/src/roots';

const MCP = '_ns_mosetta-editor_t_server_n_mcp_v_0_0_69';

const connector = { id: 'mcp', reference: MCP, pattern: '/mcp', endpoint: { kind: 'handler', handler: 'mcp' }, settings: { title: 'Shop', tools: ['shop/orders.list'] }, children: [] };

describe('an address of the site', () => {
  it('a handler of a server module, with the address\'s own settings — or it cannot be served', () => {
    expect(endpointEntryOf(connector)).toEqual({ pattern: '/mcp', kind: 'handler', module: MCP, handler: 'mcp', settings: { title: 'Shop', tools: ['shop/orders.list'] } });
    expect(endpointEntryOf({ ...connector, reference: '_ns_shop_t_component_n_card_v_1' })).toBeNull();
    expect(endpointEntryOf({ ...connector, endpoint: { kind: 'handler' } })).toBeNull();
    expect(endpointEntryOf({ ...connector, endpoint: { kind: 'mcp' } }), 'no other kind').toBeNull();
    expect(endpointEntryOf({ ...connector, endpoint: { kind: 'action', action: 'toolListPages' } }), 'an action: no settings of the address')
      .toEqual({ pattern: '/mcp', kind: 'action', module: MCP, action: 'toolListPages' });
    expect(endpointEntryOf({ id: 'p', reference: '_ns_ui_t_component_n_root_v_1', pattern: '/', children: [] }), 'a page').toBeNull();
  });

  it('the host\'s own routes are no address\'s', () => {
    expect(isReservedRoute('/__mosetta__/oauth/token')).toBe(true);
    expect(isReservedRoute('/api/server-action/x/y')).toBe(true);
    expect(isReservedRoute('/api/orders')).toBe(false);
    expect(endpointEntryOf({ ...connector, pattern: '/__mosetta__/mcp' })).toBeNull();
  });

  it('the roots file keeps an address and reads it back; the site composes nothing of it', () => {
    const entry = rootsEntryOf('pages', connector);
    expect(entry).toEqual({ refs: [], endpoint: endpointEntryOf(connector) });
    const file = parseRoots(JSON.parse(JSON.stringify(withRootsEntry(EMPTY_ROOTS, 'pages', 'mcp', entry))));
    expect(endpointsOfRoots(file)).toEqual([{ name: 'mcp', entry: endpointEntryOf(connector) }]);
    expect(referencesOfRoots(file)).toEqual([]);
  });
});
