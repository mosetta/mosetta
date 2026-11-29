// previewToken identifies what to render off the real path (a path prefix would distort
// `location` for modules inside the preview). A page's two forms:
//   <page>.<draftId> — a DRAFT preview (the editor's canvas, share links);
//   <page>.r<rev>    — an immutable PUBLISHED/ARCHIVED revision (the editor's read-only inspection).
// A prefab's are the same behind `prefab.`: `prefab.<name>.<draftId>`, `prefab.<name>.r<rev>` —
// the prefab renders as a page whose root is its root (prefabAsPage).
// Entity names are dot-free ([a-z][A-Za-z0-9]*, same as the provider's content routes), draft ids
// are dot-free too (lowercase alphanumeric/hyphen, 6+ chars) — so `r<digits>` can never collide
// with a draft id, and a prefab's token (two dots) never reads as a page's. Signing — platform, later.
import { draftPath, versionPath } from '@mosetta/content/paths';
import type { TContentKind } from '@mosetta/content';

const DRAFT_TOKEN_RE = /^([a-z][A-Za-z0-9]*)\.([a-z0-9][a-z0-9-]{5,63})$/;
const REVISION_TOKEN_RE = /^([a-z][A-Za-z0-9]*)\.r([1-9]\d{0,8})$/;
const PREFAB_PREFIX = 'prefab.';

export type TPreviewTarget
  = | { kind: TContentKind; page: string; draftId: string; rev?: undefined }
    | { kind: TContentKind; page: string; rev: number; draftId?: undefined };

export type { TPreviewTarget as IPreviewTarget };

function parseAs(kind: TContentKind, token: string): TPreviewTarget | null {
  const rev = REVISION_TOKEN_RE.exec(token);
  if (rev) return { kind, page: rev[1], rev: Number(rev[2]) };
  const draft = DRAFT_TOKEN_RE.exec(token);
  return draft ? { kind, page: draft[1], draftId: draft[2] } : null;
}

export function parsePreviewToken(token: string): TPreviewTarget | null {
  // `prefab.<draftId>` is a draft of a PAGE named prefab: the prefab form needs both dots
  const prefab = token.startsWith(PREFAB_PREFIX) ? parseAs('prefabs', token.slice(PREFAB_PREFIX.length)) : null;
  return prefab ?? parseAs('pages', token);
}

const prefixOf = (kind: TContentKind): string => (kind === 'prefabs' ? PREFAB_PREFIX : '');

export function buildPreviewToken(page: string, draftId: string, kind: TContentKind = 'pages'): string {
  return `${prefixOf(kind)}${page}.${draftId}`;
}

export function buildRevisionPreviewToken(page: string, rev: number, kind: TContentKind = 'pages'): string {
  return `${prefixOf(kind)}${page}.r${rev}`;
}

/** the content-store key the target's document lives under (drafts mutate, revisions never) */
export function previewDocPath(target: TPreviewTarget): string {
  return target.rev !== undefined
    ? versionPath(target.kind, target.page, target.rev)
    : draftPath(target.kind, target.page, target.draftId);
}

/** how the target reads in error messages: `page/draftId`, `page/r3`, `prefab frame/r2` */
export function previewTargetLabel(target: TPreviewTarget): string {
  const name = target.kind === 'prefabs' ? `prefab ${target.page}` : target.page;
  return target.rev !== undefined ? `${name}/r${target.rev}` : `${name}/${target.draftId}`;
}
