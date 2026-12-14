import { useMemo } from 'react';
import { NOOP_TELEMETRY } from '@mosetta/telemetry-core';
import type { ITelemetry } from '@mosetta/telemetry-core';
import { TELEMETRY_TOKEN } from '@mosetta/runtime/client';
import { useDiOptional } from './di';
import { useNodeOptional } from './NodeContext';
import { useComponent } from './NodeContext';

/**
 * @doc Tile telemetry hook
 *
 * Returns a telemetry handle bound to the current tile's brand, name, version, node ID, and page
 * trace ID. Safe when the host disables telemetry (degrades to a no-op handle).
 */
export function useTelemetry(): ITelemetry {
  const base = useDiOptional(TELEMETRY_TOKEN) ?? NOOP_TELEMETRY;
  const node = useNodeOptional();
  const component = useComponent();
  const brand = component?.reference?.namespace ?? '';
  const name = component?.reference?.name ?? '';
  const version = component?.reference?.version ?? '';

  return useMemo(() => {
    if (base === NOOP_TELEMETRY) return base;
    return base.child({
      stage: 'client',
      tile: {
        brand,
        name,
        version,
        side: 'component',
        nodeId: node?.id ?? '',
      },
    });
  }, [base, brand, name, version, node?.id]);
}
