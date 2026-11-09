/**
 * @doc useShippedSettings
 *
 * What of this node's settings ships to the browser. The server renders with the full settings;
 * the page's envelope then carries `transform(settings)` in this node's place. A block that
 * stores data for every visitor but shows each one a slice (every language's words, one read)
 * ships only the slice. The result must keep everything the render read — the browser hydrates
 * from the envelope. In the browser, and on a node the server did not render, it does nothing.
 */

import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { SSR_RENDER_CHANNEL_TOKEN } from '@mosetta/runtime/client';
import { useDi } from './di';
import { useNode, useRawSettings } from './NodeContext';

/**
 * Declares what of THIS node's settings ships to the browser in the page envelope. The server
 * renders with the full settings; the envelope is serialized after the body settled, with
 * `transform(settings)` in this node's place. A block that holds data for every visitor but shows
 * each one a slice of it (translations: every language stored, one language read) ships only
 * the slice.
 *
 * The one rule: the result must keep everything the render READ. The browser hydrates from the
 * envelope — a setting the render used and the transform dropped renders differently there.
 *
 * A declaration, not an effect: a server render runs a component again while actions resolve,
 * and the last declaration wins. In the browser, and on a node the server did not render, it
 * does nothing — the envelope then carries the settings as they are.
 */
export function useShippedSettings<TSettings>(transform: (settings: TSettings) => TSettings): void {
  const di = useDi(DI_CONTAINER_TOKEN);
  const { id } = useNode();
  const settings = useRawSettings<TSettings>();
  const channel = di.hasByToken(SSR_RENDER_CHANNEL_TOKEN) ? di.getByToken(SSR_RENDER_CHANNEL_TOKEN) : null;
  if (!channel?.shipSettings) return;
  channel.shipSettings(id, transform(settings) as Record<string, unknown>);
}
