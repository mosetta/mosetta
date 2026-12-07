// Honest coverage aggregation merging static UI registry with Vitest and Playwright JSON reports.

import { extractUiIdsFromText } from './parser.mjs';

function mapVitestStatus(raw) {
  if (raw === 'passed') return 'passed';
  if (raw === 'failed') return 'failed';
  if (raw === 'skipped' || raw === 'pending' || raw === 'todo' || raw === 'disabled') return 'skipped';
  return 'not-run';
}

export function parseVitestJsonReport(report) {
  const outcomes = [];
  if (!report || !Array.isArray(report.testResults)) return outcomes;

  for (const suite of report.testResults) {
    const file = typeof suite?.name === 'string' ? suite.name : '';
    const assertions = Array.isArray(suite?.assertionResults) ? suite.assertionResults : [];
    for (const assertion of assertions) {
      const ids = new Set([
        ...extractUiIdsFromText(assertion?.fullName ?? ''),
        ...extractUiIdsFromText(assertion?.title ?? ''),
      ]);
      if (ids.size === 0) continue;
      const status = mapVitestStatus(assertion?.status);
      for (const caseId of ids) {
        outcomes.push({
          caseId,
          kind: 'jsdom',
          status,
          title: assertion?.fullName || assertion?.title || '',
          file,
        });
      }
    }
  }

  return outcomes;
}

function mapPlaywrightResultStatus(raw) {
  if (raw === 'passed' || raw === 'expected') return 'passed';
  if (raw === 'skipped') return 'skipped';
  if (raw === 'failed' || raw === 'timedOut' || raw === 'interrupted' || raw === 'unexpected') return 'failed';
  return 'not-run';
}

function collectPlaywrightStepOutcomes(steps, parentStatus, file, out) {
  if (!Array.isArray(steps)) return;
  for (const step of steps) {
    const ids = extractUiIdsFromText(step?.title ?? '');
    const stepStatus = parentStatus === 'skipped'
      ? 'skipped'
      : step?.error
        ? 'failed'
        : 'passed';
    for (const caseId of ids) {
      out.push({ caseId, kind: 'browser', status: stepStatus, title: step.title ?? '', file });
    }
    collectPlaywrightStepOutcomes(step?.steps, parentStatus, file, out);
  }
}

function walkPlaywrightSuites(suites, out) {
  if (!Array.isArray(suites)) return;
  for (const suite of suites) {
    const file = typeof suite?.file === 'string' ? suite.file : '';
    const specs = Array.isArray(suite?.specs) ? suite.specs : [];
    for (const spec of specs) {
      const specIds = new Set([
        ...extractUiIdsFromText(spec?.title ?? ''),
        ...(Array.isArray(spec?.tags) ? spec.tags.flatMap((t) => extractUiIdsFromText(String(t))) : []),
      ]);
      const tests = Array.isArray(spec?.tests) ? spec.tests : [];
      for (const testEntry of tests) {
        const results = Array.isArray(testEntry?.results) ? testEntry.results : [];
        const finalResult = results[results.length - 1] ?? null;
        const resultStatus = finalResult
          ? mapPlaywrightResultStatus(finalResult.status)
          : mapPlaywrightResultStatus(testEntry?.status);

        for (const caseId of specIds) {
          out.push({
            caseId,
            kind: 'browser',
            status: resultStatus,
            title: spec?.title ?? '',
            file: spec?.file || file,
          });
        }

        if (finalResult) {
          collectPlaywrightStepOutcomes(finalResult.steps, resultStatus, spec?.file || file, out);
        }
      }
    }
    walkPlaywrightSuites(suite?.suites, out);
  }
}

export function parsePlaywrightJsonReport(report) {
  const outcomes = [];
  if (!report || !Array.isArray(report.suites)) return outcomes;
  walkPlaywrightSuites(report.suites, outcomes);
  return outcomes;
}

// Honest aggregation: skipped or not-run never counts as passed.
function aggregateKindStatus(entries) {
  if (entries.length === 0) return 'not-run';
  if (entries.some((e) => e.status === 'failed')) return 'failed';
  if (entries.some((e) => e.status === 'passed')) return 'passed';
  if (entries.some((e) => e.status === 'skipped')) return 'skipped';
  return 'not-run';
}

function aggregateOverallStatus(uiCase, jsdomStatus, browserStatus) {
  if (jsdomStatus === 'failed' || browserStatus === 'failed') return 'failed';
  if (uiCase.browser) {
    return browserStatus;
  }
  if (jsdomStatus === 'passed' || browserStatus === 'passed') return 'passed';
  if (jsdomStatus === 'skipped' || browserStatus === 'skipped') return 'skipped';
  return 'not-run';
}

/**
 * @param {any} scan
 * @param {{ vitestReports?: any[]; playwrightReports?: any[]; meta?: Record<string, any> }} [options]
 */
export function buildCoverageReport(scan, {
  vitestReports = [],
  playwrightReports = [],
  meta = {},
} = {}) {
  const outcomes = [
    ...vitestReports.flatMap(parseVitestJsonReport),
    ...playwrightReports.flatMap(parsePlaywrightJsonReport),
  ];

  const byCase = new Map();
  for (const outcome of outcomes) {
    if (!byCase.has(outcome.caseId)) byCase.set(outcome.caseId, { jsdom: [], browser: [] });
    byCase.get(outcome.caseId)[outcome.kind].push(outcome);
  }

  const caseDetails = scan.cases.map((uiCase) => {
    const bucket = byCase.get(uiCase.id) ?? { jsdom: [], browser: [] };
    const jsdomStatus = aggregateKindStatus(bucket.jsdom);
    const browserStatus = aggregateKindStatus(bucket.browser);
    const status = aggregateOverallStatus(uiCase, jsdomStatus, browserStatus);
    const hasJsdom = uiCase.jsdomRefs.length > 0;
    const hasBrowser = uiCase.browserRefs.length > 0;
    const automated = uiCase.browser ? hasBrowser : (hasJsdom || hasBrowser);
    return {
      id: uiCase.id,
      surfaceId: uiCase.surfaceId,
      browser: uiCase.browser,
      description: uiCase.description,
      file: uiCase.file,
      line: uiCase.line,
      automated,
      hasJsdom,
      hasBrowser,
      jsdomRefCount: uiCase.jsdomRefs.length,
      browserRefCount: uiCase.browserRefs.length,
      status,
      jsdomStatus,
      browserStatus,
    };
  });

  const uncoveredSurfaces = scan.surfaces
    .filter((s) => s.caseIds.length === 0)
    .map((s) => ({ id: s.id, file: s.file, description: s.description }));

  const countStatus = (list, targetStatus, field = 'status') => {
    const matched = list.filter((item) => item[field] === targetStatus);
    return { total: matched.length, ids: matched.map((item) => item.id) };
  };

  const passedOverall = countStatus(caseDetails, 'passed', 'status');
  const failedOverall = countStatus(caseDetails, 'failed', 'status');
  const skippedOverall = countStatus(caseDetails, 'skipped', 'status');
  const notRunOverall = countStatus(caseDetails, 'not-run', 'status');

  const jsdomPassed = countStatus(caseDetails, 'passed', 'jsdomStatus');
  const browserPassed = countStatus(caseDetails, 'passed', 'browserStatus');
  const jsdomFailed = countStatus(caseDetails, 'failed', 'jsdomStatus');
  const browserFailed = countStatus(caseDetails, 'failed', 'browserStatus');
  const jsdomSkipped = countStatus(caseDetails, 'skipped', 'jsdomStatus');
  const browserSkipped = countStatus(caseDetails, 'skipped', 'browserStatus');
  const jsdomNotRun = countStatus(caseDetails, 'not-run', 'jsdomStatus');
  const browserNotRun = countStatus(caseDetails, 'not-run', 'browserStatus');

  return {
    ok: scan.ok,
    meta: {
      sha: meta.sha ?? null,
      target: meta.target ?? 'local',
      mode: meta.mode ?? 'mosetta',
      generatedAt: meta.generatedAt ?? new Date().toISOString(),
    },
    surfaces: {
      total: scan.surfaces.length,
      covered: scan.surfaces.length - uncoveredSurfaces.length,
      uncovered: uncoveredSurfaces,
      ignoredCount: scan.noneSurfaces.length,
      list: scan.surfaces.map((s) => ({
        id: s.id,
        file: s.file,
        description: s.description,
        caseCount: s.caseIds.length,
      })),
    },
    cases: {
      total: caseDetails.length,
      automated: caseDetails.filter((c) => c.automated).length,
      jsdomAutomated: caseDetails.filter((c) => c.hasJsdom).length,
      browserAutomated: caseDetails.filter((c) => c.hasBrowser).length,
      browserRequired: caseDetails.filter((c) => c.browser).length,
      list: caseDetails,
    },
    execution: {
      hasReports: vitestReports.length > 0 || playwrightReports.length > 0,
      passed: {
        total: passedOverall.total,
        jsdom: jsdomPassed.total,
        browser: browserPassed.total,
        ids: passedOverall.ids,
      },
      failed: {
        total: failedOverall.total,
        jsdom: jsdomFailed.total,
        browser: browserFailed.total,
        ids: failedOverall.ids,
      },
      skipped: {
        total: skippedOverall.total,
        jsdom: jsdomSkipped.total,
        browser: browserSkipped.total,
        ids: skippedOverall.ids,
      },
      notRun: {
        total: notRunOverall.total,
        jsdom: jsdomNotRun.total,
        browser: browserNotRun.total,
        ids: notRunOverall.ids,
      },
    },
    errors: scan.errors,
  };
}
