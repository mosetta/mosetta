// Mini-cva: the shadcn variant convention without the class-variance-authority dependency.
// A component declares base classes + named variant axes + defaults; the returned builder picks
// one class set per axis and appends the caller's className last.
import { ClassNames } from './cn';

export type TVariantAxes = Record<string, Record<string, string>>;

export type TVariantProps<V extends TVariantAxes> = {
  [K in keyof V]?: keyof V[K];
} & { className?: string };

/** @deprecated Use `TVariantProps` instead. */
export type { TVariantProps as VariantProps };

export interface IVariantsConfig<V extends TVariantAxes> {
  readonly base?: string;
  readonly variants: V;
  readonly defaultVariants?: { [K in keyof V]?: keyof V[K] };
}

/**
 * Factory for variant-driven class-name builders.
 */
export class StyleVariants {
  static create<V extends TVariantAxes>({ base, variants: axes, defaultVariants }: IVariantsConfig<V>): (props?: TVariantProps<V>) => string {
    return (props?: TVariantProps<V>): string => {
      const picked = Object.keys(axes).map((axis) => {
        const choice = props?.[axis] ?? defaultVariants?.[axis];
        return choice != null ? axes[axis][choice as string] : undefined;
      });
      return ClassNames.join(base, ...picked, props?.className);
    };
  }
}

/** @deprecated Use `StyleVariants.create(config)` instead. */
export function variants<V extends TVariantAxes>(config: IVariantsConfig<V>): (props?: TVariantProps<V>) => string {
  return StyleVariants.create(config);
}
