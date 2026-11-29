import nodeCrypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  builtinModules,
  bytesToBase64,
  bytesToHex,
  crypto as browserCrypto,
  ForgeBuildError,
  path as browserPath,
} from '../src/browser-forge';

describe('@mosetta/browser-forge: nodeApiBrowser crypto & encoding', () => {
  it('matches node:crypto for sha1 and sha256 across encodings and multi-chunk inputs', () => {
    for (const sample of ['', 'mosetta', 'tile forge 🚀', 'a'.repeat(55), 'b'.repeat(56), 'c'.repeat(64), 'x'.repeat(12_000)]) {
      for (const alg of ['sha1', 'sha256'] as const) {
        for (const enc of ['hex', 'base64'] as const) {
          expect(browserCrypto.createHash(alg).update(sample).digest(enc))
            .toBe(nodeCrypto.createHash(alg).update(sample).digest(enc));
        }
      }
    }

    const enc = new TextEncoder();
    const part1 = enc.encode('chunk-one-');
    const part2Buf = enc.encode('chunk-two-').buffer;
    const part3View = new DataView(enc.encode('xxchunk-three').buffer, 2);

    const actual = browserCrypto.createHash('SHA256')
      .update(part1)
      .update(part2Buf)
      .update(part3View)
      .update('-four')
      .digest();
    const expected = nodeCrypto.createHash('sha256')
      .update('chunk-one-chunk-two-chunk-three-four')
      .digest();

    expect(bytesToHex(actual)).toBe(expected.toString('hex'));
    expect(bytesToBase64(actual)).toBe(expected.toString('base64'));
    expect(browserCrypto.getHashes()).toEqual(['sha1', 'sha256']);
  });

  it('encodes large binary buffers (> 32KB) cleanly to base64 and hex', () => {
    const big = new Uint8Array(40_000);
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
    expect(bytesToBase64(big)).toBe(Buffer.from(big).toString('base64'));
    expect(bytesToHex(big.subarray(0, 16))).toBe(Buffer.from(big.subarray(0, 16)).toString('hex'));
  });

  it('rejects unsupported algorithms with ForgeBuildError', () => {
    expect(() => browserCrypto.createHash('sha512')).toThrow(ForgeBuildError);
  });
});

describe('@mosetta/browser-forge: nodeApiBrowser POSIX path & builtins', () => {
  it('normalizes, joins, and resolves POSIX paths accurately', () => {
    expect(browserPath.sep).toBe('/');
    expect(browserPath.delimiter).toBe(':');
    expect(browserPath.posix).toBe(browserPath);
    expect(browserPath.win32).toBe(browserPath);

    expect(browserPath.normalize('')).toBe('.');
    expect(browserPath.normalize('/')).toBe('/');
    expect(browserPath.normalize('/a/b/../c/')).toBe('/a/c/');
    expect(browserPath.normalize('a/../../b')).toBe('../b');
    expect(browserPath.normalize('/../../a')).toBe('/a');

    expect(browserPath.join()).toBe('.');
    expect(browserPath.join('/a/b', '../c', 'd.ts')).toBe('/a/c/d.ts');
    expect(browserPath.join('tiles', 'hero', 'hero.tsx')).toBe('tiles/hero/hero.tsx');

    expect(browserPath.resolve('/a/b', 'c', '../d')).toBe('/a/b/d');
    expect(browserPath.resolve('/a/b', '/c/d')).toBe('/c/d');
    expect(browserPath.resolve('a', 'b')).toBe('/a/b');
    expect(browserPath.isAbsolute('/palette')).toBe(true);
    expect(browserPath.isAbsolute('palette')).toBe(false);
  });

  it('computes dirname, basename, extname, relative, and parse accurately', () => {
    expect(browserPath.dirname('')).toBe('.');
    expect(browserPath.dirname('file.ts')).toBe('.');
    expect(browserPath.dirname('/file.ts')).toBe('/');
    expect(browserPath.dirname('/repo/tiles/btn/')).toBe('/repo/tiles');
    expect(browserPath.dirname('/repo//tiles/btn.tsx')).toBe('/repo//tiles');

    expect(browserPath.basename('')).toBe('');
    expect(browserPath.basename('/')).toBe('');
    expect(browserPath.basename('/repo/tiles/btn/btn.tsx')).toBe('btn.tsx');
    expect(browserPath.basename('/repo/tiles/btn/btn.tsx', '.tsx')).toBe('btn');
    expect(browserPath.basename('/repo/tiles/.tsx', '.tsx')).toBe('.tsx');

    expect(browserPath.extname('/repo/tiles/btn.tsx')).toBe('.tsx');
    expect(browserPath.extname('/repo/.gitignore')).toBe('');
    expect(browserPath.extname('/repo/archive.tar.gz')).toBe('.gz');

    expect(browserPath.relative('/repo/packages/a', '/repo/packages/a')).toBe('');
    expect(browserPath.relative('/repo/packages/a', '/repo/packages/b/x.ts')).toBe('../b/x.ts');
    expect(browserPath.relative('/repo', '/repo/a/b')).toBe('a/b');

    expect(browserPath.parse('/repo/tiles/btn.tsx')).toEqual({
      root: '/',
      dir: '/repo/tiles',
      base: 'btn.tsx',
      ext: '.tsx',
      name: 'btn',
    });
    expect(browserPath.parse('readme.md')).toEqual({
      root: '',
      dir: '',
      base: 'readme.md',
      ext: '.md',
      name: 'readme',
    });
  });

  it('exposes the static Node builtin module names list', () => {
    expect(builtinModules).toContain('fs');
    expect(builtinModules).toContain('path');
    expect(builtinModules).toContain('crypto');
    expect(builtinModules).toContain('module');
  });
});
