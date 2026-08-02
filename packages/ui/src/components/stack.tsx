// Layout stack — lives in the LIBRARY so its dui:* classes are covered by the css scan
// (consumers may not introduce utilities). The `stack` protocol module wraps this.
import { forwardRef, type HTMLAttributes } from 'react';
import { variants, type VariantProps } from '../variants';

export const stackVariants = variants({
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
  VariantProps<{ direction: Record<'vertical' | 'horizontal', string>;
    gap: Record<'none' | 'sm' | 'md' | 'lg', string>;
    align: Record<'start' | 'center' | 'end' | 'stretch', string> }> {}

export const Stack = forwardRef<HTMLDivElement, IStackProps>(
  ({ className, direction, gap, align, ...props }, ref) => (
    <div ref={ref}
         className={stackVariants({ direction, gap, align, className })}
         {...props} />
  ),
);
Stack.displayName = 'Stack';
