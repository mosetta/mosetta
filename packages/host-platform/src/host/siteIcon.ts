// THE ICON A HOST'S SITES WEAR BY DEFAULT (ADR-0083): mosetta's own — handed to the runner with
// every request, in a header nobody outside may set. A site with an icon of its own (its content
// keeps it — `@mosetta/content/siteIcon`) wears that one in its place, and answers for it at
// /favicon.ico: both are the runner's to do, on any host.
import { SITE_ICON_HEADER } from '@mosetta/server/seo';

/** mosetta's own icon: four tiles — a page with no icon of its own on a site with none wears it */
export const MOSETTA_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
  + '<rect x="2" y="2" width="13" height="13" rx="3" fill="#1f6feb"/><rect x="17" y="2" width="13" height="13" rx="3" fill="#f2b705"/>'
  + '<rect x="2" y="17" width="13" height="13" rx="3" fill="#e5484d"/><rect x="17" y="17" width="13" height="13" rx="3" fill="#30a46c"/></svg>';
export const MOSETTA_ICON = `data:image/svg+xml,${encodeURIComponent(MOSETTA_ICON_SVG)}`;

/** the request with the host's default icon said — set only here, whatever came from outside */
export function withDefaultIcon(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.set(SITE_ICON_HEADER, MOSETTA_ICON);
  return new Request(request, { headers });
}
