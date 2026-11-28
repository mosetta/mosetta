// Tiny clsx-style class joiner — ZERO runtime deps by design (the library bundles into
// every consuming module as a dependency artifact; each dep is weight on every page).
// NO tailwind-merge conflict resolution: the variants() system composes non-overlapping class sets,
// and callers override via ORDER (later wins only when properties differ — don't fight specificity).
export type TClassValue
  = | string
  | number
  | null
  | false
  | undefined
  | TClassValue[]
  | Record<string, boolean | null | undefined>;

/** @deprecated Use `TClassValue` instead. */
export type { TClassValue as ClassValue };

/**
 * Class-name joining utility for scoped UI primitives.
 */
export class ClassNames {
  static join(...inputs: TClassValue[]): string {
    const out: string[] = [];
    for (const input of inputs) {
      if (!input && input !== 0) continue;
      if (typeof input === 'string' || typeof input === 'number') {
        out.push(String(input));
      } else if (Array.isArray(input)) {
        const nested = ClassNames.join(...input);
        if (nested) out.push(nested);
      } else if (typeof input === 'object') {
        for (const [key, on] of Object.entries(input)) {
          if (on) out.push(key);
        }
      }
    }
    return out.join(' ');
  }
}

/** @deprecated Use `ClassNames.join(...inputs)` instead. */
export function cn(...inputs: TClassValue[]): string {
  return ClassNames.join(...inputs);
}
