// previewToken identifies what to render off the real path (a path prefix would distort
// `location` for modules inside the preview). Two forms:
//   <page>.<draftId> — a DRAFT preview (the editor's canvas, share links);
//   <page>.r<rev>    — an immutable PUBLISHED/ARCHIVED revision (the editor's read-only inspection).
// Entity names are dot-free ([a-z][A-Za-z0-9]*, same as the provider's content routes), draft ids
// are dot-free too (lowercase alphanumeric/hyphen, 6+ chars) — so `r<digits>` can never collide
// with a draft id. Signing — platform, later.
import { draftPath, versionPath } from '@distrojs/content/paths';

const DRAFT_TOKEN_RE = /^([a-z][A-Za-z0-9]*)\.([a-z0-9][a-z0-9-]{5,63})$/;
const REVISION_TOKEN_RE = /^([a-z][A-Za-z0-9]*)\.r([1-9]\d{0,8})$/;

export type IPreviewTarget
  = | { page: string; draftId: string; rev?: undefined }
    | { page: string; rev: number; draftId?: undefined };

export function parsePreviewToken(token: string): IPreviewTarget | null {
  const rev = REVISION_TOKEN_RE.exec(token);
  if (rev) return { page: rev[1], rev: Number(rev[2]) };
  const draft = DRAFT_TOKEN_RE.exec(token);
  return draft ? { page: draft[1], draftId: draft[2] } : null;
}

export function buildPreviewToken(page: string, draftId: string): string {
  return `${page}.${draftId}`;
}

export function buildRevisionPreviewToken(page: string, rev: number): string {
  return `${page}.r${rev}`;
}

/** the content-store key the target's document lives under (drafts mutate, revisions never) */
export function previewDocPath(target: IPreviewTarget): string {
  return target.rev !== undefined
    ? versionPath('pages', target.page, target.rev)
    : draftPath('pages', target.page, target.draftId);
}

/** how the target reads in error messages: `page/draftId` or `page/r3` */
export function previewTargetLabel(target: IPreviewTarget): string {
  return target.rev !== undefined ? `${target.page}/r${target.rev}` : `${target.page}/${target.draftId}`;
}
