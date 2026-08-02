// shadcn card family, `dui:`-prefixed (scoped tailwind).
import { forwardRef, type HTMLAttributes } from 'react';
import { cn } from '../cn';

type DivProps = HTMLAttributes<HTMLDivElement>;

const part = (name: string, classes: string) => {
  const Part = forwardRef<HTMLDivElement, DivProps>(({ className, ...props }, ref) => (
    <div ref={ref}
         className={cn(classes, className)}
         {...props} />
  ));
  Part.displayName = name;
  return Part;
};

export const Card = part('Card',
  'dui:rounded-xl dui:border dui:border-border dui:bg-card dui:text-card-foreground dui:shadow-sm');
export const CardHeader = part('CardHeader', 'dui:flex dui:flex-col dui:gap-1.5 dui:p-6');
export const CardTitle = part('CardTitle', 'dui:font-semibold dui:leading-none dui:tracking-tight');
export const CardDescription = part('CardDescription', 'dui:text-sm dui:text-muted-foreground');
export const CardContent = part('CardContent', 'dui:p-6 dui:pt-0');
export const CardFooter = part('CardFooter', 'dui:flex dui:items-center dui:p-6 dui:pt-0');
