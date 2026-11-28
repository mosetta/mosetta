// Typography primitives for the ui-kit distributive (heading/text protocol modules render these).
// Not shadcn canon — but same conventions: variants + `dui:` prefix (scoped tailwind).
import type { HTMLAttributes, ReactElement } from 'react';
import { ClassNames } from '../cn';
import { StyleVariants, type TVariantProps } from '../variants';

const headingVariants = StyleVariants.create({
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

export function Heading({ level = 2, className, ...props }: IHeadingProps): ReactElement {
  const Tag = `h${level}` as const;
  return (
    <Tag className={headingVariants({ level, className })}
         {...props} />
  );
}

const textVariants = StyleVariants.create({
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
  TVariantProps<{
    tone: Record<'default' | 'muted' | 'destructive', string>;
    size: Record<'sm' | 'default' | 'lg', string>;
  }> {}

export function Text({ tone, size, className, ...props }: ITextProps): ReactElement {
  return (
    <p className={textVariants({ tone, size, className })}
       {...props} />
  );
}

// ---- article blocks: lists and quotes ---------------------------------------------------------

const listVariants = StyleVariants.create({
  base: 'dui:text-foreground dui:pl-6 dui:space-y-1',
  variants: {
    ordered: {
      true: 'dui:list-decimal',
      false: 'dui:list-disc',
    },
  },
  defaultVariants: { ordered: 'false' },
});

export interface IListProps extends HTMLAttributes<HTMLUListElement | HTMLOListElement> {
  readonly ordered?: boolean;
}

export function List({ ordered = false, className, ...props }: IListProps): ReactElement {
  const Tag = ordered ? 'ol' : 'ul';
  return (
    <Tag className={listVariants({ ordered: ordered ? 'true' : 'false', className })}
         {...props} />
  );
}

export function ListItem({ className, ...props }: HTMLAttributes<HTMLLIElement>): ReactElement {
  return (
    <li className={ClassNames.join('dui:text-base', className)}
        {...props} />
  );
}

export interface IBlockquoteProps extends HTMLAttributes<HTMLQuoteElement> {
  /** who said it — rendered as a footer line after the quoted blocks */
  readonly cite?: string;
}

export function Blockquote({ cite, className, children, ...props }: IBlockquoteProps): ReactElement {
  return (
    <blockquote className={ClassNames.join('dui:border-l-4 dui:border-border dui:pl-4 dui:italic dui:text-muted-foreground dui:space-y-2', className)}
                {...props}>
      {children}
      {cite ? <footer className="dui:not-italic dui:text-sm">— {cite}</footer> : null}
    </blockquote>
  );
}
