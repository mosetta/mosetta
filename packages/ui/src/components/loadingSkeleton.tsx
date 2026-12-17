// Accessible shimmer placeholder for loading lines, cards, avatars, and panels (NovaContour .dui-skeleton).
import type { CSSProperties, ReactElement } from 'react';
import { ClassNames } from '../cn';

export type TLoadingSkeletonVariant = 'line' | 'rect' | 'circle' | 'card';

export interface ILoadingSkeletonProps {
  readonly variant?: TLoadingSkeletonVariant;
  readonly lines?: number;
  readonly width?: string | number;
  readonly height?: string | number;
  readonly label?: string;
  readonly className?: string;
  readonly testId?: string;
}

function sizeStyle(width?: string | number, height?: string | number): CSSProperties | undefined {
  if (width === undefined && height === undefined) return undefined;
  return {
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

/** Shimmer placeholder with role="status", aria-busy, and reduced-motion support. */
export function LoadingSkeleton({
  variant = 'line',
  lines = 1,
  width,
  height,
  label = 'Loading',
  className,
  testId,
}: ILoadingSkeletonProps): ReactElement {
  const count = variant === 'line' ? Math.max(1, Math.floor(lines)) : 1;
  const style = sizeStyle(width, height);

  if (count > 1) {
    return (
      <div className={ClassNames.join('dui-skeleton-group', className)}
           role="status"
           aria-busy="true"
           aria-label={label}
           data-test-id={testId}>
        {Array.from({ length: count }, (_, idx) => (
          <span key={idx}
                className={ClassNames.join(
                  'dui-skeleton',
                  'dui-skeleton--line',
                  idx === count - 1 && 'dui-skeleton--line-short',
                )}
                style={idx === count - 1 ? sizeStyle(undefined, height) : style}
                aria-hidden="true" />
        ))}
      </div>
    );
  }

  return (
    <div className={ClassNames.join('dui-skeleton', `dui-skeleton--${variant}`, className)}
         role="status"
         aria-busy="true"
         aria-label={label}
         style={style}
         data-test-id={testId} />
  );
}
