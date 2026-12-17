// Pure, zero-dependency date and relative time formatters (browser + server).

export type TDateInput = Date | number | string;

export interface IFormatRelativeTimeOptions {
  readonly now?: TDateInput;
  readonly locale?: string;
  readonly style?: 'long' | 'short' | 'narrow';
}

export interface IFormatDateOptions {
  readonly locale?: string;
  readonly timeZone?: string;
  readonly includeTime?: boolean;
  readonly includeSeconds?: boolean;
  readonly style?: 'short' | 'medium' | 'long';
}

function toValidDate(input: TDateInput): Date | null {
  const date = input instanceof Date ? input : new Date(input);
  return Number.isNaN(date.getTime()) ? null : date;
}

const RELATIVE_UNITS: readonly (readonly [Intl.RelativeTimeFormatUnit, number])[] = [
  ['year', 31_536_000],
  ['month', 2_592_000],
  ['week', 604_800],
  ['day', 86_400],
  ['hour', 3600],
  ['minute', 60],
  ['second', 1],
];

function formatRelativeFallback(value: number, unit: Intl.RelativeTimeFormatUnit): string {
  const abs = Math.abs(value);
  const plural = abs === 1 ? unit : `${unit}s`;
  return value < 0 ? `${abs} ${plural} ago` : `in ${abs} ${plural}`;
}

/** Formats a timestamp relative to `now` (e.g. `just now`, `5 minutes ago`, `in 2 hours`). */
export function formatRelativeTime(input: TDateInput, options: IFormatRelativeTimeOptions = {}): string {
  const target = toValidDate(input);
  if (!target) return '';
  const base = options.now !== undefined ? toValidDate(options.now) : new Date();
  if (!base) return '';

  const diffSec = Math.round((target.getTime() - base.getTime()) / 1000);
  if (Math.abs(diffSec) < 45) return 'just now';

  const picked = RELATIVE_UNITS.find(([, step]) => Math.abs(diffSec) >= step) ?? RELATIVE_UNITS[RELATIVE_UNITS.length - 1];
  const [unit, step] = picked;
  const amount = Math.round(diffSec / step);

  try {
    const formatter = new Intl.RelativeTimeFormat(options.locale ?? 'en', {
      numeric: 'auto',
      style: options.style ?? 'long',
    });
    return formatter.format(amount, unit);
  } catch {
    // fallback: deterministic English output when Intl.RelativeTimeFormat rejects locale
    return formatRelativeFallback(amount, unit);
  }
}

/** Formats a date or timestamp consistently using `Intl.DateTimeFormat`. */
export function formatDate(input: TDateInput, options: IFormatDateOptions = {}): string {
  const date = toValidDate(input);
  if (!date) return '';
  const style = options.style ?? 'medium';
  const monthFormat = style === 'short' ? 'numeric' : style === 'long' ? 'long' : 'short';
  const formatOptions: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: monthFormat,
    day: 'numeric',
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    ...(options.includeTime ? { hour: '2-digit', minute: '2-digit' } : {}),
    ...(options.includeTime && options.includeSeconds ? { second: '2-digit' } : {}),
  };
  try {
    return new Intl.DateTimeFormat(options.locale ?? 'en-US', formatOptions).format(date);
  } catch {
    // fallback: ISO date string when locale or timeZone is invalid
    return date.toISOString();
  }
}
