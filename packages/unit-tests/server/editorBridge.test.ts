// Attaching the editor's preview agent: catalog lookup, the request that asks for it, and the
// shape of the attached node (the agent must stay out of the server render and out of the draft).
import { describe, expect, it } from 'vitest';
import {
  EDITOR_BRIDGE_NODE_ID,
  findEditorBridgeId,
  isEditorPreviewRequest,
  withEditorBridge,
} from '../../server/src/editorBridge';

const BRIDGE_V1 = '_ns_distrojs-editor_t_component_n_previewBridge_v_0_0_1';
const BRIDGE_V2 = '_ns_distrojs-editor_t_component_n_previewBridge_v_0_0_2';

describe('editor preview request', () => {
  it('asked for by ?isEditor, denied explicitly by 0/false, absent by default', () => {
    const ask = (query: string) => isEditorPreviewRequest(new URL(`https://app.test/${query}`));
    expect(ask('?previewToken=home.3&isEditor=1')).toBe(true);
    expect(ask('?isEditor')).toBe(true); // a bare flag counts
    expect(ask('?isEditor=0')).toBe(false);
    expect(ask('?isEditor=false')).toBe(false);
    expect(ask('?previewToken=home.3')).toBe(false); // the URL shared with observers
  });
});

describe('agent lookup in the provider catalog', () => {
  it('finds the agent among unrelated entities, highest version wins', () => {
    expect(findEditorBridgeId([
      '_ns_shop_t_component_n_card_v_1_0_0',
      BRIDGE_V1,
      BRIDGE_V2,
    ])).toBe(BRIDGE_V2);
  });

  it('a provider without the editor gets no attachment (production distributive)', () => {
    expect(findEditorBridgeId(['_ns_shop_t_component_n_card_v_1_0_0'])).toBeNull();
    expect(findEditorBridgeId([])).toBeNull();
    // near misses must not pass for the agent
    expect(findEditorBridgeId([
      '_ns_distrojs-editor_t_component_n_previewBridgeX_v_0_0_1',
      '_ns_distrojs-editor_t_script_n_previewBridge_v_0_0_1',
    ])).toBeNull();
  });
});

describe('attaching the agent to the render copy', () => {
  const draft = {
    id: 'home',
    pattern: '/',
    ssr: true,
    reference: '_ns_shop_t_component_n_main_v_0_0_1',
    children: [{ id: 'node-1', reference: '_ns_shop_t_component_n_card_v_0_0_1', children: [] }],
  };

  it('lands as the root last child, opted out of server rendering', () => {
    const withAgent = withEditorBridge(draft, BRIDGE_V1);
    const children = withAgent.children as Record<string, unknown>[];
    expect(children).toHaveLength(2);
    expect(children[1]).toEqual({
      id: EDITOR_BRIDGE_NODE_ID,
      reference: BRIDGE_V1,
      settings: {},
      children: [],
      ssr: false,
    });
    // the reserved id cannot collide with the `node-<n>` space the editor allocates
    expect(EDITOR_BRIDGE_NODE_ID).not.toMatch(/^node-\d+$/);
  });

  it('leaves the stored draft untouched — the agent is never persisted', () => {
    const before = JSON.stringify(draft);
    withEditorBridge(draft, BRIDGE_V1);
    expect(JSON.stringify(draft)).toBe(before);
  });

  it('keeps the rest of the page as it was (pattern, ssr, root reference)', () => {
    const withAgent = withEditorBridge(draft, BRIDGE_V1);
    expect(withAgent.pattern).toBe('/');
    expect(withAgent.ssr).toBe(true);
    expect(withAgent.reference).toBe(draft.reference);
  });

  it('a childless root gets the agent as its only child', () => {
    const bare = { id: 'home', reference: '_ns_shop_t_component_n_main_v_0_0_1' };
    expect((withEditorBridge(bare, BRIDGE_V1).children as unknown[])).toHaveLength(1);
  });
});
