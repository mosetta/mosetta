// Typography primitives for the ui-kit distributive (heading/text protocol modules render these).
// Not shadcn canon — but same conventions: variants + `dui:` prefix (scoped tailwind).
import { type HTMLAttributes } from 'react';
import { variants, type VariantProps } from '../variants';

const headingVariants = variants({
  base: 'dui:text-foreground dui:tracking-tight',
  variants: {
    level: {
      1: 'dui:text-4xl dui:font-extrabold',
      2: 'dui:text-3xl dui:font-semibold',
      3: 'dui:text-2xl dui:font-semibold',
      4: 'dui:text-xl dui:font-semibold',
    },
  },
  defaultVariants: { level: 2 },
});

export interface IHeadingProps extends HTMLAttributes<HTMLHeadingElement> {
  readonly level?: 1 | 2 | 3 | 4;
}

export function Heading({ level = 2, className, ...props }: IHeadingProps) {
  const Tag = `h${level}` as const;
  return <Tag className={headingVariants({ level, className })}
              {...props} />;
}

const textVariants = variants({
  base: 'dui:text-foreground',
  variants: {
    tone: {
      default: '',
      muted: 'dui:text-muted-foreground',
      destructive: 'dui:text-destructive',
    },
    size: {
      sm: 'dui:text-sm',
      default: 'dui:text-base',
      lg: 'dui:text-lg',
    },
  },
  defaultVariants: { tone: 'default', size: 'default' },
});

export interface ITextProps
  extends HTMLAttributes<HTMLParagraphElement>,
  VariantProps<{ tone: Record<'default' | 'muted' | 'destructive', string>;
    size: Record<'sm' | 'default' | 'lg', string> }> {}

export function Text({ tone, size, className, ...props }: ITextProps) {
  return <p className={textVariants({ tone, size, className })}
            {...props} />;
}
