// shadcn input, `dui:`-prefixed (scoped tailwind).
import { forwardRef, type InputHTMLAttributes, type ReactElement } from 'react';
import { ClassNames } from '../cn';

export interface IInputProps extends InputHTMLAttributes<HTMLInputElement> {}

export const Input = forwardRef<HTMLInputElement, IInputProps>(function Input(
  { className, ...props },
  ref,
): ReactElement {
  return (
    <input ref={ref}
           className={ClassNames.join(
             'dui:flex dui:h-9 dui:w-full dui:rounded-md dui:border dui:border-input dui:bg-transparent',
             'dui:px-3 dui:py-1 dui:text-sm dui:shadow-sm dui:transition-colors dui:outline-none',
             'dui:placeholder:text-muted-foreground dui:focus-visible:ring-2 dui:focus-visible:ring-ring',
             'dui:disabled:cursor-not-allowed dui:disabled:opacity-50',
             className,
           )}
           {...props} />
  );
});
