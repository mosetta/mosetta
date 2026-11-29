import type { IAggregateColumn } from '@mosetta/telemetry';

export interface IFormattedEventDateTime {
  readonly date: string;
  readonly time: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** Shared pure formatting and clipboard utilities for telemetry workbench tiles. */
export class TelemetryFormat {
  static pad2(n: number): string {
    return String(n).padStart(2, '0');
  }

  /** Split an ISO timestamp into local `YYYY-MM-DD` date and `HH:MM:SS.mmm` time columns. */
  static formatEventDateTime(iso: string): IFormattedEventDateTime {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) {
      const t = iso.indexOf('T');
      return t < 0 ? { date: '—', time: iso } : { date: iso.slice(0, t), time: iso.slice(t + 1, t + 13) };
    }
    const d = new Date(ms);
    const date = `${d.getFullYear()}-${TelemetryFormat.pad2(d.getMonth() + 1)}-${TelemetryFormat.pad2(d.getDate())}`;
    const time = `${TelemetryFormat.pad2(d.getHours())}:${TelemetryFormat.pad2(d.getMinutes())}:${TelemetryFormat.pad2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
    return { date, time };
  }

  /** Format a recent query `usedAt` ISO string as `YYYY-MM-DD HH:MM`. */
  static formatUsedAt(iso: string): string {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso;
    const d = new Date(ms);
    return `${d.getFullYear()}-${TelemetryFormat.pad2(d.getMonth() + 1)}-${TelemetryFormat.pad2(d.getDate())} ${TelemetryFormat.pad2(d.getHours())}:${TelemetryFormat.pad2(d.getMinutes())}`;
  }

  /** Format the human-readable period pill label for a query time window. */
  static formatPeriodLabel(options: {
    readonly fromMs?: number;
    readonly toMs?: number;
    readonly isAll: boolean;
  }): string {
    const { fromMs, toMs, isAll } = options;
    if (isAll) return 'All time';
    if (fromMs === undefined && toMs === undefined) return 'Custom time';
    const start = fromMs !== undefined ? new Date(fromMs) : null;
    const end = toMs !== undefined ? new Date(toMs) : null;
    if (start && end) {
      const sameDay = start.getFullYear() === end.getFullYear()
        && start.getMonth() === end.getMonth()
        && start.getDate() === end.getDate();
      return sameDay
        ? `${TelemetryFormat.formatHm(start)} – ${TelemetryFormat.formatHm(end)}`
        : `${TelemetryFormat.formatDayHm(start)} – ${TelemetryFormat.formatDayHm(end)}`;
    }
    if (start) return `≥ ${TelemetryFormat.formatDayHm(start)}`;
    return `≤ ${TelemetryFormat.formatDayHm(end!)}`;
  }

  /** Format an aggregate metric cell with unit suffix when applicable. */
  static formatMetricValue(val: string | number | undefined, col: IAggregateColumn): string {
    if (val === undefined) return '0';
    if (typeof val === 'number' && col.unit === 'ms') return `${val}ms`;
    return String(val);
  }

  /** Format an ISO bucket timestamp into a compact `HH:MM:SS` / `HH:MM` axis label. */
  static shortBucketLabel(iso: string): string {
    const t = iso.indexOf('T');
    if (t < 0) return iso;
    return iso.slice(t + 1, t + 16);
  }

  /** Copy plain text to the browser clipboard with legacy textarea fallback. */
  static async copyText(text: string): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // fallback: Clipboard API denied or unavailable; try legacy textarea copy.
      }
    }
    if (typeof document === 'undefined') return false;
    try {
      const el = document.createElement('textarea');
      el.value = text;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(el);
      return ok;
    } catch {
      // fallback: legacy execCommand copy is unavailable in this environment.
      return false;
    }
  }

  private static formatHm(d: Date): string {
    return `${TelemetryFormat.pad2(d.getHours())}:${TelemetryFormat.pad2(d.getMinutes())}`;
  }

  private static formatDayHm(d: Date): string {
    return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${TelemetryFormat.formatHm(d)}`;
  }
}
