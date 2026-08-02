// previewToken=<page>.<rev>: entity names are dot-free ([a-z][A-Za-z0-9]*, same as
// the provider's content routes), the rev is a positive integer. The token identifies the revision
// on its own — preview is matched independently of the path, which stays the page's real path
// (a path prefix would distort `location` for modules inside the preview). Signing — platform, later.
const PREVIEW_TOKEN_RE = /^([a-z][A-Za-z0-9]*)\.([1-9][0-9]*)$/;

export interface IPreviewTarget {
  page: string;
  rev: string;
}

export function parsePreviewToken(token: string): IPreviewTarget | null {
  const m = PREVIEW_TOKEN_RE.exec(token);
  return m ? { page: m[1], rev: m[2] } : null;
}

export function buildPreviewToken(page: string, rev: number | string): string {
  return `${page}.${rev}`;
}
