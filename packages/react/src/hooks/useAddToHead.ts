/**
 * @doc useAddToHead
 *
 * Writes a tag into the page's head from a block: `addToHead(key, tag, attributes, html)` — a
 * `<link>`, a `<script>`, a `<meta>`, a `<style>`. Call it during render, not in an effect: on the
 * server the tag must land before the page ships. The write is idempotent by `key` on both sides —
 * the same key again replaces the tag, so a re-render is harmless. Keys the framework reserves for
 * itself are ignored with a warning.
 */

import { useMemo } from 'react';
import { useDi } from './di';
import { HEAD_WRITER_TOKEN, IHeadWriter, RESERVED_HEAD_KEYS } from '@mosetta/runtime/client';

// Modules write head tags DURING RENDER — on the server the tag must land in the per-request
// collector before the body settles (an effect would fire after the page shipped). The write is
// therefore idempotent by key on both sides (last-write-wins in the collector, upsert in the DOM
// twin) — StrictMode's double render is harmless.
// FRAMEWORK keys are reserved: a write under one is ignored with a warning — the hook is the
// module-facing surface, the framework's own writers (the ssr recorder) bypass it.
export function useAddToHead(): IHeadWriter['addToHead'] {
  const writer = useDi(HEAD_WRITER_TOKEN);
  return useMemo(() => {
    const write = writer.addToHead.bind(writer);
    const warned = new Set<string>();
    return (...args) => {
      const [key, tag, attributes, html] = args;
      if (RESERVED_HEAD_KEYS.has(key)) {
        if (!warned.has(key)) {
          warned.add(key);
          console.warn(`[mosetta] head key "${key}" is reserved for the framework — write ignored`);
        }
        return;
      }
      write(key, tag, attributes, html);
    };
  }, [writer]);
}
