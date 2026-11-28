// A MOSAIC — a 4×4 pattern of tiles drawn from a name. mosetta builds pages from blocks the way
// a mosaic is laid from tiles; the pattern makes a site (or a person) recognisable at a glance
// and never changes while the name does not.
import type { ComponentProps, ReactElement } from 'react';

const TILES = ['#2f5bea', '#11a69a', '#f2b635', '#f0685a', '#7a4cc2'] as const;

/**
 * Deterministic 4×4 color-tile pattern generator backed by FNV-1a hashing.
 */
export class MosaicPattern {
  static digest(text: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
  }

  static cells(seed: string): readonly (string | null)[] {
    return Array.from({ length: 16 }, (_, i) => {
      const h = MosaicPattern.digest(`${seed}#${i}`);
      return h % 5 === 0 ? null : TILES[(h >>> 4) % TILES.length];
    });
  }
}

export interface IMosaicProps extends Omit<ComponentProps<'svg'>, 'width' | 'height' | 'viewBox'> {
  /** the name the tiles are drawn from */
  readonly seed: string;
  /** the square's side, in pixels */
  readonly size: number;
  /** the colour of a bare cell — defaults to a faint grey */
  readonly bare?: string;
}

/** a name's tiles: sixteen cells, some left bare, the rest coloured — the same name, the same mosaic */
export function Mosaic({ seed, size, bare = 'rgba(127, 127, 127, 0.14)', ...rest }: IMosaicProps): ReactElement {
  const cell = size / 4;
  const gap = Math.max(1, Math.round(size / 24));
  const cells = MosaicPattern.cells(seed);
  return (
    <svg width={size}
         height={size}
         viewBox={`0 0 ${size} ${size}`}
         aria-hidden="true"
         {...rest}>
      {cells.map((fill, i) => (
        <rect key={i}
              x={(i % 4) * cell + gap / 2}
              y={Math.floor(i / 4) * cell + gap / 2}
              width={cell - gap}
              height={cell - gap}
              rx={gap}
              fill={fill ?? bare} />
      ))}
    </svg>
  );
}
