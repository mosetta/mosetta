import { Errors } from '@mosetta/core';
import type { INpmAbbreviatedMetadata } from './lockTypes';

const EXOTIC_SPEC_RE = /^(?:git\+|git:\/\/|github:|gitlab:|bitbucket:|https?:|file:|link:|workspace:|npm:|patch:|jsr:|catalog:)/i;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export interface ISemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

interface IComparator {
  readonly op: '=' | '>' | '>=' | '<' | '<=';
  readonly target: ISemver;
}

interface IPartialVersion {
  readonly major: number | null;
  readonly minor: number | null;
  readonly patch: number | null;
  readonly prerelease: readonly (number | string)[];
}

function parsePrerelease(raw: string): readonly (number | string)[] {
  return raw.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part));
}

export function parseSemver(raw: string): ISemver | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? parsePrerelease(m[4]) : [],
  };
}

function comparePrereleasePart(x: number | string, y: number | string): number {
  if (x === y) return 0;
  if (typeof x === 'number' && typeof y === 'number') return x - y;
  if (typeof x === 'number') return -1;
  if (typeof y === 'number') return 1;
  return x < y ? -1 : 1;
}

function comparePrerelease(aPre: readonly (number | string)[], bPre: readonly (number | string)[]): number {
  if (!aPre.length && !bPre.length) return 0;
  if (!aPre.length) return 1;
  if (!bPre.length) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const x = aPre[i];
    const y = bPre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const diff = comparePrereleasePart(x, y);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function compareSemver(a: ISemver, b: ISemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  return comparePrerelease(a.prerelease, b.prerelease);
}

function parseNumericPart(segment: string | undefined): number | null | undefined {
  if (segment === undefined || segment === '*' || segment.toLowerCase() === 'x') return null;
  if (!/^\d+$/.test(segment)) return undefined;
  return Number(segment);
}

function parsePartialVersion(raw: string): IPartialVersion | null {
  const cleaned = raw.trim().replace(/^[v=]+/, '');
  if (!cleaned || cleaned === '*' || cleaned.toLowerCase() === 'x') {
    return { major: null, minor: null, patch: null, prerelease: [] };
  }
  const [core, prePart] = cleaned.split('-', 2);
  const parts = core.split('.');
  if (parts.length > 3) return null;
  const major = parseNumericPart(parts[0]);
  const minor = parseNumericPart(parts[1]);
  const patch = parseNumericPart(parts[2]);
  if (major === undefined || minor === undefined || patch === undefined) return null;
  const prerelease = prePart ? parsePrerelease(prePart.split('+')[0]) : [];
  return { major, minor, patch, prerelease };
}

function caretUpperBound(p: IPartialVersion & { readonly major: number }): ISemver {
  if (p.major > 0) return { major: p.major + 1, minor: 0, patch: 0, prerelease: [] };
  if (p.minor === null) return { major: 1, minor: 0, patch: 0, prerelease: [] };
  if (p.minor > 0) return { major: 0, minor: p.minor + 1, patch: 0, prerelease: [] };
  if (p.patch === null) return { major: 0, minor: 1, patch: 0, prerelease: [] };
  return { major: 0, minor: 0, patch: p.patch + 1, prerelease: [] };
}

function expandCaret(raw: string): IComparator[] | null {
  const p = parsePartialVersion(raw);
  if (!p) return null;
  if (p.major === null) return [];
  const lower: ISemver = { major: p.major, minor: p.minor ?? 0, patch: p.patch ?? 0, prerelease: p.prerelease };
  const upper = caretUpperBound({ ...p, major: p.major });
  return [{ op: '>=', target: lower }, { op: '<', target: upper }];
}

function expandTilde(raw: string): IComparator[] | null {
  const p = parsePartialVersion(raw);
  if (!p) return null;
  if (p.major === null) return [];
  const lower: ISemver = { major: p.major, minor: p.minor ?? 0, patch: p.patch ?? 0, prerelease: p.prerelease };
  const upper: ISemver = p.minor === null
    ? { major: p.major + 1, minor: 0, patch: 0, prerelease: [] }
    : { major: p.major, minor: p.minor + 1, patch: 0, prerelease: [] };
  return [{ op: '>=', target: lower }, { op: '<', target: upper }];
}

function expandWildcardOrExact(p: IPartialVersion): IComparator[] {
  if (p.major === null) return [];
  if (p.minor === null) {
    return [
      { op: '>=', target: { major: p.major, minor: 0, patch: 0, prerelease: [] } },
      { op: '<', target: { major: p.major + 1, minor: 0, patch: 0, prerelease: [] } },
    ];
  }
  if (p.patch === null) {
    return [
      { op: '>=', target: { major: p.major, minor: p.minor, patch: 0, prerelease: [] } },
      { op: '<', target: { major: p.major, minor: p.minor + 1, patch: 0, prerelease: [] } },
    ];
  }
  return [{ op: '=', target: { major: p.major, minor: p.minor, patch: p.patch, prerelease: p.prerelease } }];
}

function expandToken(token: string): IComparator[] | null {
  const trimmed = token.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'x' || trimmed === 'latest') return [];
  if (trimmed.startsWith('^')) return expandCaret(trimmed.slice(1));
  if (trimmed.startsWith('~')) return expandTilde(trimmed.slice(1));

  const opMatch = /^(>=|<=|>|<|=)(.+)$/.exec(trimmed);
  if (opMatch) {
    const op = opMatch[1] as IComparator['op'];
    const p = parsePartialVersion(opMatch[2]);
    if (!p || p.major === null) return null;
    return [{ op, target: { major: p.major, minor: p.minor ?? 0, patch: p.patch ?? 0, prerelease: p.prerelease } }];
  }

  const p = parsePartialVersion(trimmed);
  return p ? expandWildcardOrExact(p) : null;
}

function parseHyphenRange(loRaw: string, hiRaw: string): IComparator[] | null {
  const lo = parsePartialVersion(loRaw);
  const hi = parsePartialVersion(hiRaw);
  if (!lo || !hi || lo.major === null || hi.major === null) return null;
  const out: IComparator[] = [
    { op: '>=', target: { major: lo.major, minor: lo.minor ?? 0, patch: lo.patch ?? 0, prerelease: lo.prerelease } },
  ];
  if (hi.minor === null) out.push({ op: '<', target: { major: hi.major + 1, minor: 0, patch: 0, prerelease: [] } });
  else if (hi.patch === null) out.push({ op: '<', target: { major: hi.major, minor: hi.minor + 1, patch: 0, prerelease: [] } });
  else out.push({ op: '<=', target: { major: hi.major, minor: hi.minor, patch: hi.patch, prerelease: hi.prerelease } });
  return out;
}

function parseComparatorSet(clause: string): IComparator[] | null {
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(clause.trim());
  if (hyphen) return parseHyphenRange(hyphen[1], hyphen[2]);
  const tokens = clause.trim().split(/\s+/).filter(Boolean);
  const comparators: IComparator[] = [];
  for (const token of tokens) {
    const expanded = expandToken(token);
    if (!expanded) return null;
    comparators.push(...expanded);
  }
  return comparators;
}

function matchesComparator(ver: ISemver, comp: IComparator): boolean {
  const cmp = compareSemver(ver, comp.target);
  switch (comp.op) {
    case '=':
      return cmp === 0;
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
    default:
      return Errors.assertNever(comp.op, 'matchesComparator');
  }
}

function allowsPrerelease(ver: ISemver, set: readonly IComparator[]): boolean {
  if (!ver.prerelease.length) return true;
  return set.some((c) => c.target.prerelease.length > 0
    && c.target.major === ver.major
    && c.target.minor === ver.minor
    && c.target.patch === ver.patch);
}

export function satisfiesRange(version: string, range: string): boolean {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  const trimmed = range.trim();
  if (!trimmed || trimmed === '*' || trimmed === 'latest') return !parsed.prerelease.length;
  for (const clause of trimmed.split('||')) {
    const set = parseComparatorSet(clause);
    if (!set || !allowsPrerelease(parsed, set)) continue;
    if (set.every((c) => matchesComparator(parsed, c))) return true;
  }
  return false;
}

export function isSupportedRange(range: string): boolean {
  const trimmed = range.trim();
  if (!trimmed || EXOTIC_SPEC_RE.test(trimmed)) return false;
  if (trimmed === '*' || trimmed === 'latest') return true;
  const clauses = trimmed.split('||');
  return clauses.length > 0 && clauses.every((clause) => parseComparatorSet(clause) !== null);
}

export function selectBestVersion(metadata: INpmAbbreviatedMetadata, range: string, preferred?: string | null): string | null {
  const trimmed = range.trim();
  if (trimmed === 'latest') {
    const tagged = metadata['dist-tags']?.latest;
    if (tagged && metadata.versions[tagged]) return tagged;
  }
  if (preferred && metadata.versions[preferred] && satisfiesRange(preferred, trimmed)) {
    return preferred;
  }
  let bestVer: string | null = null;
  let bestSemver: ISemver | null = null;
  for (const ver of Object.keys(metadata.versions)) {
    if (!satisfiesRange(ver, trimmed)) continue;
    const sv = parseSemver(ver);
    if (!sv) continue;
    if (!bestSemver || compareSemver(sv, bestSemver) > 0) {
      bestSemver = sv;
      bestVer = ver;
    }
  }
  return bestVer;
}
