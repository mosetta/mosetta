// Layout stack — lives in the LIBRARY so its dui:* classes are covered by the css scan
// (consumers may not introduce utilities). The `stack` protocol module wraps this.
import { forwardRef, type HTMLAttributes, type ReactElement } from 'react';
import { StyleVariants, type TVariantProps } from '../variants';

export const stackVariants = StyleVariants.create({
  base: 'dui:flex',
  variants: {
    direction: {
      vertical: 'dui:flex-col',
      horizontal: 'dui:flex-row',
    },
    gap: {
      none: 'dui:gap-0',
      sm: 'dui:gap-2',
      md: 'dui:gap-4',
      lg: 'dui:gap-6',
    },
    align: {
      start: 'dui:items-start',
      center: 'dui:items-center',
      end: 'dui:items-end',
      stretch: 'dui:items-stretch',
    },
  },
  defaultVariants: { direction: 'vertical', gap: 'md', align: 'stretch' },
});

export interface IStackProps
  extends HTMLAttributes<HTMLDivElement>,
  TVariantProps<{
    direction: Record<'vertical' | 'horizontal', string>;
    gap: Record<'none' | 'sm' | 'md' | 'lg', string>;
    align: Record<'start' | 'center' | 'end' | 'stretch', string>;
  }> {}

export const Stack = forwardRef<HTMLDivElement, IStackProps>(function Stack(
  { className, direction, gap, align, ...props },
  ref,
): ReactElement {
  return (
    <div ref={ref}
         className={stackVariants({ direction, gap, align, className })}
         {...props} />
  );
});
