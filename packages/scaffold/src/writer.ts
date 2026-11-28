import fs from 'node:fs';
import path from 'node:path';
import { ScaffoldConflictError, ScaffoldPathError } from './errors';

export { ScaffoldConflictError } from './errors';

export interface IWriteScaffoldOptions {
  readonly overwrite?: boolean;
}

export interface IWriteScaffoldResult {
  readonly created: readonly string[];
  readonly skipped: readonly string[];
  readonly absolutePaths: readonly string[];
}

export interface IScaffoldFileSystem {
  existsSync(targetPath: string): boolean;
  mkdirSync(targetPath: string, options: { readonly recursive: true }): unknown;
  writeFileSync(targetPath: string, content: string, encoding: 'utf8'): void;
}

interface IPlannedFile {
  readonly normalized: string;
  readonly absolute: string;
  readonly content: string;
}

/** Validates relative scaffold paths and writes generated files atomically after preflight conflict checks. */
export class ScaffoldWriter {
  constructor(private readonly fileSystem: IScaffoldFileSystem = fs) {}

  static validateRelativePath(
    rootDir: string,
    relativePath: string,
  ): { readonly normalized: string; readonly absolute: string } {
    const segments = ScaffoldWriter.parseSafeSegments(relativePath);
    const normalized = segments.join('/');
    const absolute = path.resolve(rootDir, normalized);
    const relativeCheck = path.relative(rootDir, absolute);

    if (!relativeCheck || relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
      throw new ScaffoldPathError(
        `Invalid scaffold path "${relativePath}": target escapes root directory.`,
        relativePath,
      );
    }

    return { normalized, absolute };
  }

  private static parseSafeSegments(relativePath: string): readonly string[] {
    if (typeof relativePath !== 'string' || relativePath.length === 0) {
      throw new ScaffoldPathError('Scaffold file path must be a non-empty relative path.', relativePath);
    }
    if (relativePath.includes('\0')) {
      throw new ScaffoldPathError(
        `Invalid scaffold path "${relativePath}": NUL bytes are not allowed.`,
        relativePath,
      );
    }
    if (relativePath.includes('\\')) {
      throw new ScaffoldPathError(
        `Invalid scaffold path "${relativePath}": use forward slashes.`,
        relativePath,
      );
    }
    if (path.isAbsolute(relativePath) || /^[A-Za-z]:\//.test(relativePath)) {
      throw new ScaffoldPathError(
        `Invalid scaffold path "${relativePath}": absolute paths are not allowed.`,
        relativePath,
      );
    }

    const segments = relativePath.split('/');
    for (const segment of segments) {
      if (segment === '' || segment === '.' || segment === '..') {
        throw new ScaffoldPathError(
          `Invalid scaffold path "${relativePath}": path traversal or empty segments are not allowed.`,
          relativePath,
        );
      }
    }
    return segments;
  }

  write(
    rootDir: string,
    files: ReadonlyMap<string, string>,
    options?: IWriteScaffoldOptions,
  ): IWriteScaffoldResult {
    if (typeof rootDir !== 'string' || rootDir.length === 0 || rootDir.includes('\0')) {
      throw new ScaffoldPathError('Target rootDir must be a valid non-empty directory path.', rootDir);
    }

    const overwrite = options?.overwrite ?? false;
    const resolvedRoot = path.resolve(rootDir);
    const plan: IPlannedFile[] = [];
    const existing: string[] = [];

    for (const [relPath, content] of files.entries()) {
      const validated = ScaffoldWriter.validateRelativePath(resolvedRoot, relPath);
      if (!overwrite && this.fileSystem.existsSync(validated.absolute)) {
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

    return this.commitPlan(plan);
  }

  private commitPlan(plan: readonly IPlannedFile[]): IWriteScaffoldResult {
    const created: string[] = [];
    const absolutePaths: string[] = [];

    for (const item of plan) {
      this.fileSystem.mkdirSync(path.dirname(item.absolute), { recursive: true });
      this.fileSystem.writeFileSync(item.absolute, item.content, 'utf8');
      created.push(item.normalized);
      absolutePaths.push(item.absolute);
    }

    return {
      created,
      skipped: [],
      absolutePaths,
    };
  }
}

const defaultWriter = new ScaffoldWriter();

/** @deprecated Use `new ScaffoldWriter().write(...)` instead. */
export function writeScaffoldFiles(
  rootDir: string,
  files: ReadonlyMap<string, string>,
  options?: IWriteScaffoldOptions,
): IWriteScaffoldResult {
  return defaultWriter.write(rootDir, files, options);
}
