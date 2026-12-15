import { describe, expect, it } from 'vitest';
import type { IBlueprint } from '@mosetta/core';
import { EDITOR_BRIDGE_NODE_ID, requestedEditorBridge, withEditorBridge } from '../../server/src/editorBridge';
import { PreviewDomInspector } from '../../../node_modules/@mosetta/editor/tiles/previewBridge/previewAgentDom';
import { PreviewBridgeProtocol } from '../../../node_modules/@mosetta/editor/tiles/previewBridge/previewBridgeCommon';

describe('PreviewBridgeProtocol <-> server requestedEditorBridge / withEditorBridge contract', () => {
  it('accepts PreviewBridgeProtocol.bridgeIdOf(...) end-to-end and preserves the agent across live edits', () => {
    const bridgeRef = PreviewBridgeProtocol.bridgeIdOf({
      namespace: '@mosetta/editor',
      version: '0.0.103',
      name: 'canvas',
      type: 'component',
    });
    const canonicalBridgeId = '@mosetta/editor@0.0.103/previewBridge/component';
    const catalog = {
      [canonicalBridgeId]: { id: canonicalBridgeId },
      '@mosetta/docs@0.0.10/page/component': { id: '@mosetta/docs@0.0.10/page/component' },
    };

    const previewUrl = new URL(`https://docs.mosetta.dev/cli?previewToken=cli.r11&editorBridge=${encodeURIComponent(bridgeRef)}`);
    const resolved = requestedEditorBridge(previewUrl, catalog);
    expect(resolved).toBe(canonicalBridgeId);

    const draft: IBlueprint = {
      id: 'cli',
      pattern: '/cli',
      reference: '@mosetta/docs@0.0.10/page',
      children: [{ id: 'node-1', reference: '@mosetta/docs@0.0.10/article', children: [] }],
    };
    const attached = withEditorBridge(draft as unknown as Record<string, unknown>, resolved!) as unknown as IBlueprint;
    expect(attached.children?.map((c) => c.id)).toEqual(['node-1', EDITOR_BRIDGE_NODE_ID]);
    expect(attached.children?.[1]?.reference).toBe(canonicalBridgeId);

    // Live edit sent from the editor omits the agent node; PreviewDomInspector.withAgentNode keeps it.
    const edited: IBlueprint = {
      ...draft,
      children: [{ id: 'node-1', reference: '@mosetta/docs@0.0.10/article', settings: { title: 'Updated' }, children: [] }],
    };
    const merged = PreviewDomInspector.withAgentNode(attached, edited, bridgeRef);
    expect(merged.children?.map((c) => c.id)).toEqual(['node-1', EDITOR_BRIDGE_NODE_ID]);
  });
});
