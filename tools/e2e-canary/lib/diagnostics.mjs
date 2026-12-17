/**
 * Attach console, uncaught pageerror, HTTP 5xx, and slow request collectors to a Playwright Page.
 * Helps catch silent runtime/tile/API regressions even when the visible UI partially recovers.
 */

/** A document or API request still in flight after this long is written to the log at once. */
const SLOW_REQUEST_MS = 10_000;

const REQUEST_KINDS = new Set(['document', 'fetch', 'xhr']);

/** Method and address of a request without the values of its query: a preview token or a code travels there. */
function requestLine(request) {
  let place = request.url();
  try {
    const url = new URL(place);
    const keys = [...url.searchParams.keys()].join('&');
    place = url.origin + url.pathname + (keys ? `?${keys}` : '');
  } catch {
    place = place.slice(0, 120);
  }
  return `${request.resourceType()} ${request.method()} ${place}`;
}

export function attachPageDiagnostics(page, label) {
  const consoleErrors = [];
  const pageErrors = [];
  const serverErrors = [];
  const slowRequests = [];
  const inFlight = new Map();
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

  // The Workbench blocks the whole section until the document of the next one has arrived, and a
  // timeout on a click names only the skeleton. The request that kept the section waiting is logged here.
  const noteSlow = (request, wait, ms, suffix = '') => {
    if (!REQUEST_KINDS.has(request.resourceType())) return;
    const line = `[${label}] ${wait} ${ms}ms: ${requestLine(request)}${suffix}`;
    slowRequests.push(line);
    console.log(line);
  };

  page.on('request', (request) => {
    if (!REQUEST_KINDS.has(request.resourceType())) return;
    const started = Date.now();
    const timer = setTimeout(() => {
      if (inFlight.get(request)?.started === started) noteSlow(request, 'still waiting after', Date.now() - started);
    }, SLOW_REQUEST_MS);
    timer.unref?.();
    inFlight.set(request, { started, timer });
  });

  const settle = (request, failure) => {
    const entry = inFlight.get(request);
    if (!entry) return;
    clearTimeout(entry.timer);
    inFlight.delete(request);
    const ms = Date.now() - entry.started;
    if (ms >= SLOW_REQUEST_MS) noteSlow(request, 'took', ms, failure ? ` (${failure})` : '');
  };
  page.on('requestfinished', (request) => settle(request));
  page.on('requestfailed', (request) => settle(request, request.failure()?.errorText));
  page.on('close', () => {
    for (const { timer } of inFlight.values()) clearTimeout(timer);
    inFlight.clear();
  });

  return {
    consoleErrors,
    pageErrors,
    serverErrors,
    slowRequests,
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
