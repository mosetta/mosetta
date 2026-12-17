// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  downloadBlob,
  formatBytes,
  formatDate,
  formatDuration,
  formatRelativeTime,
  toCsv,
} from '../src/format';

describe('@mosetta/app-kit/format', () => {
  describe('formatBytes', () => {
    it('formats binary and decimal byte sizes cleanly', () => {
      expect(formatBytes(0)).toBe('0 B');
      expect(formatBytes(512)).toBe('512 B');
      expect(formatBytes(1024)).toBe('1 KB');
      expect(formatBytes(1536)).toBe('1.5 KB');
      expect(formatBytes(1024 * 1024 * 12)).toBe('12 MB');
      expect(formatBytes(-2048)).toBe('-2 KB');
      expect(formatBytes(1500, { binary: false })).toBe('1.5 KB');
      expect(formatBytes(1536, { decimals: 2 })).toBe('1.5 KB');
      expect(formatBytes(Number.NaN)).toBe('0 B');
      expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B');
    });
  });

  describe('formatDuration', () => {
    it('formats milliseconds, seconds, minutes, hours, days, and compact variants', () => {
      expect(formatDuration(0)).toBe('0 ms');
      expect(formatDuration(-5)).toBe('0 ms');
      expect(formatDuration(Number.NaN)).toBe('0 ms');
      expect(formatDuration(0.4)).toBe('<1 ms');
      expect(formatDuration(250)).toBe('250 ms');
      expect(formatDuration(1450)).toBe('1.45 s');
      expect(formatDuration(12_500)).toBe('12.5 s');
      expect(formatDuration(135_000)).toBe('2m 15s');
      expect(formatDuration(120_000)).toBe('2m');
      expect(formatDuration(5_400_000)).toBe('1h 30m');
      expect(formatDuration(7_200_000)).toBe('2h');
      expect(formatDuration(90_000_000)).toBe('1d 1h');
      expect(formatDuration(86_400_000)).toBe('1d');
      expect(formatDuration(250, { compact: true })).toBe('250ms');
      expect(formatDuration(135_000, { compact: true })).toBe('2m15s');
    });
  });

  describe('formatRelativeTime and formatDate', () => {
    it('formats past, future, and near-now timestamps relative to a reference time', () => {
      const now = new Date('2026-12-17T12:00:00Z');
      expect(formatRelativeTime(new Date('2026-12-17T11:59:30Z'), { now })).toBe('just now');
      expect(formatRelativeTime(new Date('2026-12-17T11:55:00Z'), { now })).toBe('5 minutes ago');
      expect(formatRelativeTime(new Date('2026-12-17T14:00:00Z'), { now })).toBe('in 2 hours');
      expect(formatRelativeTime(new Date('2026-12-16T12:00:00Z'), { now })).toBe('yesterday');
      expect(formatRelativeTime('invalid-date', { now })).toBe('');
      expect(formatRelativeTime(now, { now: 'invalid-now' })).toBe('');
    });

    it('formats dates deterministically with timezone and time options', () => {
      const date = '2026-12-17T15:30:45Z';
      expect(formatDate(date, { timeZone: 'UTC', locale: 'en-US' })).toBe('Dec 17, 2026');
      expect(formatDate(date, { timeZone: 'UTC', locale: 'en-US', style: 'short' })).toBe('12/17/2026');
      expect(formatDate(date, { timeZone: 'UTC', locale: 'en-US', includeTime: true, includeSeconds: true })).toContain('30:45');
      expect(formatDate('not-a-date')).toBe('');
      expect(formatDate(date, { timeZone: 'Invalid/Zone' })).toBe('2026-12-17T15:30:45.000Z');
    });
  });

  describe('toCsv and downloadBlob', () => {
    it('serializes RFC 4180 CSV, escapes quotes/commas/newlines, and neutralizes spreadsheet formulas', () => {
      const rows = [
        { name: 'Alpha, "One"', score: 42, formula: '=CMD|calc', notes: 'line1\nline2', empty: null },
        { name: 'Beta', score: 99, formula: '+SUM(A1:A2)', notes: new Date('2026-12-17T00:00:00.000Z'), empty: undefined },
      ];
      const csv = toCsv(rows);
      const lines = csv.split('\r\n');
      expect(lines[0]).toBe('name,score,formula,notes,empty');
      expect(lines[1]).toBe('"Alpha, ""One""",42,\'=CMD|calc,"line1\nline2",');
      expect(csv).toContain('\'+SUM(A1:A2)');
      expect(csv).toContain('2026-12-17T00:00:00.000Z');

      const raw = toCsv([{ f: '=1+1' }], { sanitizeFormulas: false, includeHeader: false, bom: true });
      expect(raw).toBe('\uFEFF=1+1');

      const custom = toCsv(
        [{ a: 1, b: 2 }],
        {
          delimiter: ';',
          columns: [{ key: 'a', header: 'Col A', format: (v) => `#${String(v)}` }],
        },
      );
      expect(custom).toBe('Col A\r\n#1');
      expect(toCsv([])).toBe('');
    });

    it('downloads a Blob/string/Uint8Array via anchor click and revokes URL, returning false when DOM unavailable', () => {
      expect(downloadBlob('hello', 'test.txt', { doc: null })).toBe(false);

      const createObjectURL = vi.fn(() => 'blob:mock-url');
      const revokeObjectURL = vi.fn();
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

      const okText = downloadBlob('hello,world', 'report.csv', {
        mimeType: 'text/csv',
        doc: document,
        urlApi: { createObjectURL, revokeObjectURL },
      });
      const okBytes = downloadBlob(new Uint8Array([1, 2, 3]), 'bin.dat', {
        doc: document,
        urlApi: { createObjectURL, revokeObjectURL },
      });
      const okBlob = downloadBlob(new Blob(['ok']), 'blob.txt', {
        doc: document,
        urlApi: { createObjectURL, revokeObjectURL },
      });

      expect(okText).toBe(true);
      expect(okBytes).toBe(true);
      expect(okBlob).toBe(true);
      expect(createObjectURL).toHaveBeenCalledTimes(3);
      expect(revokeObjectURL).toHaveBeenCalledTimes(3);
      expect(clickSpy).toHaveBeenCalledTimes(3);
      expect(document.querySelectorAll('a')).toHaveLength(0);
      clickSpy.mockRestore();
    });
  });
});
