// shadcn button, adapted: `dui:` prefix (scoped tailwind), no asChild/Slot
// (radix arrives with a later batch — the dep ritual is not worth one prop now).
import { forwardRef, type ButtonHTMLAttributes, type ReactElement } from 'react';
import { StyleVariants, type TVariantProps } from '../variants';

export const buttonVariants = StyleVariants.create({
  base:
    'dui:inline-flex dui:items-center dui:justify-center dui:gap-2 dui:whitespace-nowrap '
    + 'dui:rounded-md dui:text-sm dui:font-medium dui:transition-colors dui:outline-none '
    + 'dui:focus-visible:ring-2 dui:focus-visible:ring-ring '
    + 'dui:disabled:pointer-events-none dui:disabled:opacity-50 dui:shrink-0 dui:cursor-pointer '
    // a button is often an anchor (a block's button leads somewhere): no browser underline on it
    + 'dui:no-underline',
  variants: {
    variant: {
      default: 'dui:bg-primary dui:text-primary-foreground dui:hover:bg-primary/90',
      secondary: 'dui:bg-secondary dui:text-secondary-foreground dui:hover:bg-secondary/80',
      destructive: 'dui:bg-destructive dui:text-destructive-foreground dui:hover:bg-destructive/90',
      outline: 'dui:border dui:border-input dui:bg-background dui:hover:bg-accent dui:hover:text-accent-foreground',
      ghost: 'dui:hover:bg-accent dui:hover:text-accent-foreground',
      link: 'dui:text-primary dui:underline-offset-4 dui:hover:underline',
    },
    size: {
      default: 'dui:h-9 dui:px-4 dui:py-2',
      sm: 'dui:h-8 dui:rounded-md dui:px-3 dui:text-xs',
      lg: 'dui:h-10 dui:rounded-md dui:px-8',
      icon: 'dui:h-9 dui:w-9',
    },
  },
  defaultVariants: { variant: 'default', size: 'default' },
});

export interface IButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>,
  TVariantProps<{
    variant: Record<'default' | 'secondary' | 'destructive' | 'outline' | 'ghost' | 'link', string>;
    size: Record<'default' | 'sm' | 'lg' | 'icon', string>;
  }> {}

export const Button = forwardRef<HTMLButtonElement, IButtonProps>(function Button(
  { className, variant, size, type, ...props },
  ref,
): ReactElement {
  return (
    <button ref={ref}
            type={type ?? 'button'}
            className={buttonVariants({ variant, size, className })}
            {...props} />
  );
});
