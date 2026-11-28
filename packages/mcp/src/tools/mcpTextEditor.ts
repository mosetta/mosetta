import { Errors } from '@mosetta/core';
import { gunzip, parseTar } from '@mosetta/tar';
import { McpToolError } from '../errors';

/** Default and maximum line counts returned by a single file read. */
export const LINES_DEFAULT = 400;
export const LINES_MAX = 2000;

const MATCHES_MAX = 100;
const MATCH_LINE_MAX = 240;

export interface ITextEdit {
  readonly path: string;
  readonly old: string;
  readonly new: string;
  readonly all?: boolean;
}

export interface INumberedText {
  readonly text: string;
  readonly from: number;
  readonly to: number;
  readonly total: number;
}

export interface ISearchFilesOptions {
  readonly path?: string;
  readonly ignoreCase?: boolean;
}

export interface ISearchFilesResult {
  readonly matches: string[];
  readonly more: number;
}

/**
 * Pure text utilities backing MCP code tools: line-numbered slices, exact-match
 * multi-file edits, regex search across source trees, and npm tarball extraction.
 */
export class McpTextEditor {
  /** Returns lines `from`… of `text` (`lines` of them), numbered as an editor numbers them. */
  static numbered(text: string, from = 1, lines = LINES_DEFAULT): INumberedText {
    const all = text.split('\n');
    if (all.length > 1 && all[all.length - 1] === '') all.pop();
    const start = Math.max(1, Math.floor(from));
    const clampedLines = Math.max(1, Math.min(LINES_MAX, Math.floor(lines)));
    const end = Math.min(all.length, start + clampedLines - 1);
    const width = String(end).length;
    const shown = all.slice(start - 1, end).map((line, index) => `${String(start + index).padStart(width)}\t${line}`);
    return { text: shown.join('\n'), from: start, to: end, total: all.length };
  }

  /**
   * Applies `edits` in order, each over the file as earlier edits left it. Each edit's `old` text
   * must match once (unless `all: true`), or `McpToolError` is thrown without mutating `files`.
   */
  static applyTextEdits(
    files: Readonly<Record<string, string>>,
    edits: readonly ITextEdit[],
  ): Record<string, string> {
    const changed: Record<string, string> = {};
    edits.forEach((edit, index) => {
      const at = `edits[${index}] (${edit.path})`;
      const current = changed[edit.path] ?? files[edit.path];
      if (current === undefined) throw new McpToolError(`${at}: no such file — write it whole with "write"`);
      if (!edit.old) throw new McpToolError(`${at}: "old" is the exact text to change, never empty`);
      if (edit.old === edit.new) throw new McpToolError(`${at}: "old" and "new" are the same`);
      const count = current.split(edit.old).length - 1;
      if (count === 0) {
        throw new McpToolError(`${at}: "old" is not in the file — read it again and copy the text exactly, spaces and line breaks included`);
      }
      if (count > 1 && !edit.all) {
        throw new McpToolError(`${at}: "old" occurs ${count} times — give more of the text around it, or "all": true`);
      }
      changed[edit.path] = edit.all
        ? current.split(edit.old).join(edit.new)
        : current.replace(edit.old, () => edit.new);
    });
    return changed;
  }

  /** Matches `pattern` as a regular expression over every line of `files`. */
  static searchFiles(
    files: Readonly<Record<string, string>>,
    pattern: string,
    options: ISearchFilesOptions = {},
  ): ISearchFilesResult {
    const { path = '', ignoreCase = false } = options;
    let re: RegExp;
    try {
      re = new RegExp(pattern, ignoreCase ? 'i' : '');
    } catch (caught) {
      throw new McpToolError(`pattern: not a regular expression (${Errors.toError(caught).message})`);
    }
    const matches: string[] = [];
    let more = 0;
    for (const [file, text] of Object.entries(files).sort(([left], [right]) => left.localeCompare(right))) {
      if (path && !file.startsWith(path)) continue;
      text.split('\n').forEach((line, index) => {
        if (!re.test(line)) return;
        if (matches.length >= MATCHES_MAX) {
          more += 1;
          return;
        }
        const preview = line.length > MATCH_LINE_MAX ? `${line.slice(0, MATCH_LINE_MAX)}…` : line;
        matches.push(`${file}:${index + 1}: ${preview}`);
      });
    }
    return { matches, more };
  }

  /** Unpacks an npm gzip tarball into a map of relative paths (with leading `package/` stripped). */
  static async packageFiles(tarball: Uint8Array): Promise<Map<string, Uint8Array>> {
    const files = new Map<string, Uint8Array>();
    for (const entry of parseTar(await gunzip(tarball)) as { name: string; data: Uint8Array }[]) {
      const name = entry.name.replace(/^[^/]+\//, '');
      if (name) files.set(name, entry.data);
    }
    return files;
  }
}
