// Mini-cva: the shadcn variant convention without the class-variance-authority dependency.
// A component declares base classes + named variant axes + defaults; the returned builder picks
// one class set per axis and appends the caller's className last.
import { cn } from './cn';

type VariantAxes = Record<string, Record<string, string>>;

type VariantProps<V extends VariantAxes> = {
  [K in keyof V]?: keyof V[K];
} & { className?: string };

export interface IVariantsConfig<V extends VariantAxes> {
  readonly base?: string;
  readonly variants: V;
  readonly defaultVariants?: { [K in keyof V]?: keyof V[K] };
}

export function variants<V extends VariantAxes>({ base, variants: axes, defaultVariants }: IVariantsConfig<V>) {
  return (props?: VariantProps<V>): string => {
    const picked = Object.keys(axes).map((axis) => {
      const choice = props?.[axis] ?? defaultVariants?.[axis];
      return choice != null ? axes[axis][choice as string] : undefined;
    });
    return cn(base, ...picked, props?.className);
  };
}

export type { VariantProps };
