// A MOSAIC — a 4×4 pattern of tiles drawn from a name. mosetta builds pages from blocks the way
// a mosaic is laid from tiles; the pattern makes a site (or a person) recognisable at a glance
// and never changes while the name does not. The cabinet wears it on every site, the workbench
// on the project and the account.
import { ComponentProps } from 'react';

const TILES = ['#2f5bea', '#11a69a', '#f2b635', '#f0685a', '#7a4cc2'];

function digest(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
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
export function Mosaic({ seed, size, bare = 'rgba(127, 127, 127, 0.14)', ...rest }: IMosaicProps) {
  const cell = size / 4;
  const gap = Math.max(1, Math.round(size / 24));
  const cells = Array.from({ length: 16 }, (_, i) => {
    const h = digest(`${seed}#${i}`);
    return h % 5 === 0 ? null : TILES[(h >>> 4) % TILES.length];
  });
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
