// Pure, zero-dependency byte size and duration formatters.

export interface IFormatBytesOptions {
  readonly decimals?: number;
  readonly binary?: boolean;
}

export interface IFormatDurationOptions {
  readonly compact?: boolean;
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

function stripTrailingZeroes(value: string): string {
  return value.includes('.') ? value.replace(/\.?0+$/, '') : value;
}

/** Formats a byte count into a human-readable string (e.g. `1.5 KB`, `12 MB`). */
export function formatBytes(bytes: number, options: IFormatBytesOptions = {}): string {
  if (!Number.isFinite(bytes)) return '0 B';
  const sign = bytes < 0 ? '-' : '';
  const abs = Math.abs(bytes);
  if (abs === 0) return '0 B';
  const base = options.binary === false ? 1000 : 1024;
  const decimals = Math.max(0, Math.min(6, options.decimals ?? (abs >= base ? 1 : 0)));
  const exponent = Math.min(Math.floor(Math.log(abs) / Math.log(base)), BYTE_UNITS.length - 1);
  const scaled = abs / (base ** exponent);
  const formatted = exponent === 0 ? String(Math.round(scaled)) : stripTrailingZeroes(scaled.toFixed(decimals));
  return `${sign}${formatted} ${BYTE_UNITS[exponent]}`;
}

function formatSubMinute(ms: number, compact: boolean): string {
  if (ms === 0) return compact ? '0ms' : '0 ms';
  if (ms < 1) return compact ? '<1ms' : '<1 ms';
  if (ms < 1000) return `${Math.round(ms)}${compact ? 'ms' : ' ms'}`;
  const seconds = ms / 1000;
  const value = seconds >= 10 ? stripTrailingZeroes(seconds.toFixed(1)) : stripTrailingZeroes(seconds.toFixed(2));
  return `${value}${compact ? 's' : ' s'}`;
}

/** Formats a duration in milliseconds into a concise human-readable string (e.g. `250 ms`, `1.4 s`, `2m 15s`). */
export function formatDuration(ms: number, options: IFormatDurationOptions = {}): string {
  const compact = options.compact === true;
  if (!Number.isFinite(ms) || ms <= 0) return compact ? '0ms' : '0 ms';
  if (ms < 60_000) return formatSubMinute(ms, compact);

  const totalSeconds = Math.round(ms / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const sep = compact ? '' : ' ';

  if (days > 0) return hours > 0 ? `${days}d${sep}${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h${sep}${minutes}m` : `${hours}h`;
  return seconds > 0 ? `${minutes}m${sep}${seconds}s` : `${minutes}m`;
}
