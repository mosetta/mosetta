// shadcn card family, `dui:`-prefixed (scoped tailwind).
import { forwardRef, type ForwardRefExoticComponent, type HTMLAttributes, type ReactElement, type RefAttributes } from 'react';
import { ClassNames } from '../cn';

type TDivProps = HTMLAttributes<HTMLDivElement>;
type TCardPart = ForwardRefExoticComponent<TDivProps & RefAttributes<HTMLDivElement>>;

function createCardPart(name: string, classes: string): TCardPart {
  const Part = forwardRef<HTMLDivElement, TDivProps>(function CardPart({ className, ...props }, ref): ReactElement {
    return (
      <div ref={ref}
           className={ClassNames.join(classes, className)}
           {...props} />
    );
  });
  Part.displayName = name;
  return Part;
}

export const Card = createCardPart(
  'Card',
  'dui:rounded-xl dui:border dui:border-border dui:bg-card dui:text-card-foreground dui:shadow-sm',
);
export const CardHeader = createCardPart('CardHeader', 'dui:flex dui:flex-col dui:gap-1.5 dui:p-6');
export const CardTitle = createCardPart('CardTitle', 'dui:font-semibold dui:leading-none dui:tracking-tight');
export const CardDescription = createCardPart('CardDescription', 'dui:text-sm dui:text-muted-foreground');
export const CardContent = createCardPart('CardContent', 'dui:p-6 dui:pt-0');
export const CardFooter = createCardPart('CardFooter', 'dui:flex dui:items-center dui:p-6 dui:pt-0');
