// previewToken=<page>.<draftId>: entity names are dot-free ([a-z][A-Za-z0-9]*, same as
// the provider's content routes), draft ids are dot-free too (lowercase alphanumeric/hyphen). The
// token identifies the DRAFT on its own — preview is matched independently of the path, which stays
// the page's real path (a path prefix would distort `location` for modules inside the preview).
// Signing — platform, later.
const PREVIEW_TOKEN_RE = /^([a-z][A-Za-z0-9]*)\.([a-z0-9][a-z0-9-]{5,63})$/;

export interface IPreviewTarget {
  page: string;
  draftId: string;
}

export function parsePreviewToken(token: string): IPreviewTarget | null {
  const m = PREVIEW_TOKEN_RE.exec(token);
  return m ? { page: m[1], draftId: m[2] } : null;
}

export function buildPreviewToken(page: string, draftId: string): string {
  return `${page}.${draftId}`;
}
