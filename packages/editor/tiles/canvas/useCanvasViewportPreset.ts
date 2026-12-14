// The canvas's reader of the viewport preset: the workbench's one choice, followed live — every
// canvas mounted in the container draws at the preset the author picked, in whichever canvas.
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useDi } from '@mosetta/react';
import { useSyncExternalStore } from 'react';
import { ensureViewportPreset } from './canvasViewportPresets';
import type { TViewportPreset } from './canvasViewportPresets';

export function useCanvasViewportPreset(): {
  readonly preset: TViewportPreset;
  readonly select: (next: TViewportPreset) => void;
} {
  const store = ensureViewportPreset(useDi(DI_CONTAINER_TOKEN));
  const preset = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return { preset, select: store.select };
}
