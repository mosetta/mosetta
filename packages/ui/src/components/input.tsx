// shadcn input, `dui:`-prefixed (scoped tailwind).
import { forwardRef, type InputHTMLAttributes } from 'react';
import { cn } from '../cn';

export interface IInputProps extends InputHTMLAttributes<HTMLInputElement> {}

export const Input = forwardRef<HTMLInputElement, IInputProps>(({ className, ...props }, ref) => (
  <input ref={ref}
         className={cn(
           'dui:flex dui:h-9 dui:w-full dui:rounded-md dui:border dui:border-input dui:bg-transparent',
           'dui:px-3 dui:py-1 dui:text-sm dui:shadow-sm dui:transition-colors dui:outline-none',
           'dui:placeholder:text-muted-foreground dui:focus-visible:ring-2 dui:focus-visible:ring-ring',
           'dui:disabled:cursor-not-allowed dui:disabled:opacity-50',
           className,
         )}
         {...props} />
));
Input.displayName = 'Input';
