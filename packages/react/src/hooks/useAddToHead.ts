import { useMemo } from 'react';
import { useDi } from '@distrojs/react/di';
import { HEAD_WRITER_TOKEN, IHeadWriter, RESERVED_HEAD_KEYS } from '@distrojs/runtime/client';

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
    return (key, tag, attributes, html) => {
      if (RESERVED_HEAD_KEYS.has(key)) {
        if (!warned.has(key)) {
          warned.add(key);
          console.warn(`[distrojs] head key "${key}" is reserved for the framework — write ignored`);
        }
        return;
      }
      write(key, tag, attributes, html);
    };
  }, [writer]);
}
