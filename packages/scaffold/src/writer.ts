import fs from 'node:fs';
import path from 'node:path';

export interface IWriteScaffoldOptions {
  readonly overwrite?: boolean;
}

export interface IWriteScaffoldResult {
  readonly created: readonly string[];
  readonly skipped: readonly string[];
  readonly absolutePaths: readonly string[];
}

export class ScaffoldConflictError extends Error {
  readonly code = 'ALREADY_EXISTS' as const;

  readonly existing: readonly string[];

  constructor(existing: readonly string[]) {
    super(`Refusing to overwrite existing scaffold files: ${existing.join(', ')}`);
    this.name = 'ScaffoldConflictError';
    this.existing = [...existing];
  }
}

function validateRelativePath(rootDir: string, relativePath: string): { readonly normalized: string; readonly absolute: string } {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw new Error('Scaffold file path must be a non-empty relative path.');
  }
  if (relativePath.includes('\0')) {
    throw new Error(`Invalid scaffold path "${relativePath}": NUL bytes are not allowed.`);
  }
  if (relativePath.includes('\\')) {
    throw new Error(`Invalid scaffold path "${relativePath}": use forward slashes.`);
  }
  if (path.isAbsolute(relativePath) || /^[A-Za-z]:\//.test(relativePath)) {
    throw new Error(`Invalid scaffold path "${relativePath}": absolute paths are not allowed.`);
  }

  const segments = relativePath.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`Invalid scaffold path "${relativePath}": path traversal or empty segments are not allowed.`);
    }
  }

  const normalized = segments.join('/');
  const absolute = path.resolve(rootDir, normalized);
  const relativeCheck = path.relative(rootDir, absolute);
  if (!relativeCheck || relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
    throw new Error(`Invalid scaffold path "${relativePath}": target escapes root directory.`);
  }

  return { normalized, absolute };
}

export function writeScaffoldFiles(
  rootDir: string,
  files: ReadonlyMap<string, string>,
  options?: IWriteScaffoldOptions,
): IWriteScaffoldResult {
  if (typeof rootDir !== 'string' || rootDir.length === 0 || rootDir.includes('\0')) {
    throw new Error('Target rootDir must be a valid non-empty directory path.');
  }

  const overwrite = options?.overwrite ?? false;
  const resolvedRoot = path.resolve(rootDir);
  const plan: { readonly normalized: string; readonly absolute: string; readonly content: string }[] = [];
  const existing: string[] = [];

  for (const [relPath, content] of files.entries()) {
    const validated = validateRelativePath(resolvedRoot, relPath);
    if (!overwrite && fs.existsSync(validated.absolute)) {
      existing.push(validated.normalized);
    }
    plan.push({
      normalized: validated.normalized,
      absolute: validated.absolute,
      content,
    });
  }

  if (existing.length > 0) {
    throw new ScaffoldConflictError(existing);
  }

  const created: string[] = [];
  const absolutePaths: string[] = [];

  for (const item of plan) {
    fs.mkdirSync(path.dirname(item.absolute), { recursive: true });
    fs.writeFileSync(item.absolute, item.content, 'utf8');
    created.push(item.normalized);
    absolutePaths.push(item.absolute);
  }

  return {
    created,
    skipped: [],
    absolutePaths,
  };
}
