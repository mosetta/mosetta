import { isPaletteAllowedKey, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import type { ICodeIoKeyOptions, TCodeIoOperation } from './codeIo';

interface IDraftIoKeyCheckInput {
  readonly operation: TCodeIoOperation;
  readonly method: string;
  readonly key: string;
  readonly options?: ICodeIoKeyOptions;
}

function draftPoolUpdate(options?: ICodeIoKeyOptions): boolean {
  const match = options?.ifMatch;
  return Boolean(match && match !== '*') || options?.ifNoneMatch === '*';
}

function allowedDraftSnapshot(input: IDraftIoKeyCheckInput): boolean {
  const { operation, method, options } = input;
  if (options?.side !== 'private') return false;
  if (method === 'GET') return true;
  return operation === 'draft.add' && (method === 'DELETE' || (method === 'PUT' && options.ifNoneMatch === '*'));
}

function allowedDraftStateKey(input: IDraftIoKeyCheckInput): boolean | undefined {
  const { operation, method, key, options } = input;
  const mayUpdate = operation === 'draft.add' && method === 'PUT' && draftPoolUpdate(options);
  if (key === 'drafts/pool.json') return method === 'GET' || (options?.side === 'public' && mayUpdate);
  if (!options?.palette) return undefined;
  const prefix = `drafts/${options.palette}/`;
  if (!key.startsWith(prefix)) return undefined;
  const name = key.slice(prefix.length);
  if (name === 'revisions.json') {
    return options.side === 'private' && operation === 'draft.add' && (method === 'GET' || mayUpdate);
  }
  if (/^pool-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/.test(name)) {
    return allowedDraftSnapshot(input);
  }
  return undefined;
}

export function allowedDraftKey(input: IDraftIoKeyCheckInput): boolean {
  const { operation, method, key, options } = input;
  const stateAllowed = allowedDraftStateKey(input);
  if (stateAllowed !== undefined) return stateAllowed;
  if (operation === 'draft.list') return false;
  if (method === 'GET' && key === STORE_INDEX_KEY) return true;
  if (!key.startsWith('drafts/') || !['GET', 'PUT', 'DELETE', 'LIST'].includes(method)) return false;
  return !options?.palette || isPaletteAllowedKey(options.palette, key, 'draft');
}
