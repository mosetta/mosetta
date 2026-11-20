import { describe, expect, it } from 'vitest';
import {
  CODE_GRANT,
  MEDIA_GRANT,
  PREVIEWS_GRANT,
  actionOfPath,
  grantAllows,
  grantOf,
  grantedListing,
} from '../../services/src/protocolEntry';

describe('@mosetta/services portable package (zero Cloudflare)', () => {
  it('parses server-action paths, validates grants, and filters listings without Cloudflare runtime', async () => {
    const parsed = actionOfPath('/api/server-action/_ns_assistant_t_server_n_assistant_v_0_0_7/turn');
    expect(parsed).toEqual({
      fullId: '_ns_assistant_t_server_n_assistant_v_0_0_7',
      brand: 'assistant',
      tile: 'assistant',
      action: 'turn',
    });
    expect(actionOfPath('/not-an-action')).toBeNull();

    const grant = grantOf(['mosetta-editor/content', PREVIEWS_GRANT, MEDIA_GRANT, CODE_GRANT, 'mosetta-editor/content']);
    expect(grant).toEqual(['mosetta-editor/content', PREVIEWS_GRANT, MEDIA_GRANT, CODE_GRANT]);
    expect(grantOf(['../bad'])).toBeNull();

    expect(grantAllows(grant!, 'mosetta-editor', 'content')).toBe(true);
    expect(grantAllows(grant!, 'mosetta-editor', 'memory')).toBe(false);
    expect(grantAllows(['mosetta-editor'], 'mosetta-editor', 'memory')).toBe(true);

    const filtered = await grantedListing(
      Response.json({
        modules: [
          { module: '_ns_mosetta-editor_t_server_n_content_v_0_0_1' },
          { module: '_ns_mosetta-editor_t_server_n_memory_v_0_0_1' },
        ],
      }),
      ['mosetta-editor/content'],
    );
    expect(await filtered.json()).toEqual({
      modules: [{ module: '_ns_mosetta-editor_t_server_n_content_v_0_0_1' }],
    });
  });
});
