/**
 * Attach console, uncaught pageerror, and HTTP 5xx collectors to a Playwright Page.
 * Helps catch silent runtime/tile/API regressions even when the visible UI partially recovers.
 */
export function attachPageDiagnostics(page, label) {
  const consoleErrors = [];
  const pageErrors = [];
  const serverErrors = [];
  // Ignore Cloudflare Web Analytics RUM beacons blocked by strict CSP (e.g. auth.mosetta.org script-src 'none').
  const ignoredUrls = ['static.cloudflareinsights.com/beacon.min.js', '/cdn-cgi/rum'];

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const locUrl = msg.location()?.url || '';
    // Ignore expected intentional negative-test network 403/401/404 browser logs when flagged.
    if (ignoredUrls.some((pattern) => text.includes(pattern) || locUrl.includes(pattern))) return;
    consoleErrors.push(`[${label}] console.error: ${text}${locUrl ? ` (${locUrl})` : ''}`);
  });

  page.on('pageerror', (err) => {
    pageErrors.push(`[${label}] pageerror: ${err instanceof Error ? err.message : String(err)}`);
  });

  page.on('response', (res) => {
    const status = res.status();
    if (status < 500) return;
    const url = res.url();
    if (ignoredUrls.some((pattern) => url.includes(pattern))) return;
    serverErrors.push(`[${label}] HTTP ${status} ${res.request().method()} ${url}`);
  });

  return {
    consoleErrors,
    pageErrors,
    serverErrors,
    ignorePattern(pattern) {
      ignoredUrls.push(pattern);
    },
    clear() {
      consoleErrors.length = 0;
      pageErrors.length = 0;
      serverErrors.length = 0;
    },
    assertClean(stage) {
      const problems = [...pageErrors, ...serverErrors, ...consoleErrors];
      if (problems.length > 0) {
        throw new Error(`Unexpected browser/server errors during "${stage}" (${label}):\n${problems.join('\n')}`);
      }
    },
  };
}
