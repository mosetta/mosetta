import { COMMON_SCOPE } from '@mosetta/server-action/access';

/** A logical resource scope belongs to one project; its display title is not its identity. */
export interface IProjectScope {
  readonly projectId: string;
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly resourceCount?: number;
}

export interface IScopeFields {
  readonly title: string;
  readonly description?: string;
}

export type TScopeWriteResult = { readonly ok: true; readonly scope: IProjectScope }
  | { readonly ok: false; readonly code: 'NO_PROJECT' | 'INVALID_SCOPE' | 'TITLE_TAKEN' | 'NOT_FOUND' | 'CONFLICT' };

export type TScopeDeleteResult = { readonly ok: true; readonly scopeId: string }
  | { readonly ok: false; readonly code: 'NO_PROJECT' | 'NOT_FOUND' | 'PROTECTED_SCOPE' | 'SCOPE_IN_USE' | 'CONFLICT' };

/** Scope storage. Authorization and checks against resource/role references belong to the caller. */
export interface IProjectScopesRegistry {
  scopes(projectId: string): Promise<IProjectScope[]>;
  scope(projectId: string, scopeId: string): Promise<IProjectScope | null>;
  createScope(projectId: string, fields: IScopeFields, accessRevision?: number): Promise<TScopeWriteResult>;
  /** replace display fields at this revision; an omitted description clears it */
  updateScope(projectId: string, scopeId: string, revision: number, fields: IScopeFields, accessRevision?: number): Promise<TScopeWriteResult>;
  /** delete an empty non-default scope at this revision */
  deleteScope?(projectId: string, scopeId: string, revision: number, accessRevision?: number): Promise<TScopeDeleteResult>;
}

/** Normalization shared by the SQL and memory adapters. */
export class ScopeFields {
  static of(input: IScopeFields): { title: string; description: string; key: string } | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => key !== 'title' && key !== 'description')) return null;
    if (typeof input.title !== 'string' || (input.description !== undefined && typeof input.description !== 'string')) return null;
    const title = input.title.trim().normalize('NFC');
    const description = (input.description ?? '').trim().normalize('NFC');
    if (!title || title.length > 80 || description.length > 1000) return null;
    return { title, description, key: title.toLowerCase() };
  }

  static common(projectId: string, createdAt: string): IProjectScope {
    return { projectId, id: COMMON_SCOPE, title: 'Common', description: '', revision: 1, createdAt };
  }

  static idOf(unique: string): string {
    return `s_${unique.replace(/-/g, '')}`;
  }

  static sorted(scopes: readonly IProjectScope[]): IProjectScope[] {
    return scopes.map((scope) => ({ ...scope })).sort((a, b) => {
      if (a.id === COMMON_SCOPE && b.id !== COMMON_SCOPE) return -1;
      if (b.id === COMMON_SCOPE && a.id !== COMMON_SCOPE) return 1;
      const left = a.title.toLowerCase();
      const right = b.title.toLowerCase();
      return left < right ? -1 : left > right ? 1 : a.id.localeCompare(b.id);
    });
  }
}
