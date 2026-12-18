import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertNonProductionTarget,
  assertNonProductionUrl,
  resolveTargetConfig,
  sanitizeText,
} from '../lib/safety.mjs';
import { expandTargets, parseCliArgs, parseScenarioList } from '../cli.mjs';

test('fail-closed guard blocks every production target alias and domain variant', () => {
  const forbiddenTargets = [
    '',
    '   ',
    'prod',
    'PROD',
    'production',
    'mosetta.org',
    'platform.mosetta.org',
    'api.mosetta.org',
    'auth.mosetta.org',
    'demo.mosetta.app',
    'mosetta.app',
    'https://mosetta.org',
    'unknown-stage',
    'example.com',
  ];

  for (const target of forbiddenTargets) {
    assert.throws(
      () => assertNonProductionTarget(target),
      /SAFETY FAIL-CLOSED/,
      `Expected target "${target}" to be rejected`,
    );
    assert.throws(
      () => expandTargets(target),
      /SAFETY FAIL-CLOSED/,
      `Expected expandTargets("${target}") to fail closed`,
    );
  }
});

test('fail-closed URL guard blocks prod domains, userinfo, non-HTTP protocols, and unknown hosts', () => {
  const forbiddenUrls = [
    '',
    'not-a-url',
    'https://mosetta.org/',
    'https://platform.mosetta.org/api/server-action/',
    'https://api.mosetta.org/mcp',
    'https://auth.mosetta.org/e2e/sign-in',
    'https://landing.mosetta.app/',
    'https://MOSETTA.ORG./',
    'http://sub.mosetta.app:443/test',
    'https://user:pass@platform.mosetta.dev/',
    'https://mosetta.org@platform.mosetta.dev/',
    'https://platform.mosetta.dev/?redirect=https://mosetta.org',
    'https://evil.example.com/',
    'file:///etc/passwd',
    'javascript:alert(1)',
  ];

  for (const url of forbiddenUrls) {
    assert.throws(
      () => assertNonProductionUrl(url, 'unit-test'),
      /SAFETY FAIL-CLOSED/,
      `Expected URL "${url}" to be rejected`,
    );
  }
});

test('allowed non-production targets and URLs resolve cleanly', () => {
  const vps = resolveTargetConfig('stage-vps');
  assert.equal(vps.id, 'stage-vps');
  assert.equal(vps.platformOrigin, 'https://platform.mosetta.link');
  assert.equal(vps.apiOrigin, 'https://api.mosetta.link');
  assert.equal(vps.authOrigin, 'https://auth.mosetta.link');
  assert.equal(vps.siteOrigin('stress-1'), 'https://stress-1.mosetta.link');

  const cf = resolveTargetConfig('stage-cf');
  assert.equal(cf.id, 'stage-cf');
  assert.equal(cf.platformOrigin, 'https://platform.mosetta.dev');
  assert.equal(cf.siteOrigin('stress-2'), 'https://stress-2.mosetta.dev');

  assert.equal(resolveTargetConfig('stage').id, 'stage-cf');
  assert.equal(resolveTargetConfig('docker').id, 'docker');
  assert.deepEqual(expandTargets('both'), ['stage-vps', 'stage-cf']);
  assert.deepEqual(expandTargets('all'), ['docker', 'stage-vps', 'stage-cf']);

  assert.doesNotThrow(() => assertNonProductionUrl('http://127.0.0.1:8080/v2/pipeline'));
  assert.doesNotThrow(() => assertNonProductionUrl('http://localhost:8082/ns/app-1/dump'));
  assert.doesNotThrow(() => assertNonProductionUrl('https://stress-x.mosetta.link/raw-probe'));
  assert.doesNotThrow(() => assertNonProductionUrl('https://stress-x.mosetta.dev/raw-probe'));
});

test('sanitizeText redacts secrets, bearer tokens, and session cookies', () => {
  const secret = 'super-secret-e2e-value-12345';
  const raw = `Error with ${secret}, Authorization: Bearer eyJhbGciOi.payload.sig, Cookie: __Host-mosetta-session=abc123; mosetta-session=xyz789`;
  const clean = sanitizeText(raw, [secret]);
  assert.doesNotMatch(clean, /super-secret-e2e-value-12345/);
  assert.doesNotMatch(clean, /eyJhbGciOi/);
  assert.doesNotMatch(clean, /abc123/);
  assert.doesNotMatch(clean, /xyz789/);
  assert.match(clean, /\[REDACTED\]/);
});

test('CLI argument and scenario parsing handles defaults and rejects invalid inputs', () => {
  const opts = parseCliArgs(['--target', 'both', '--scenarios=1,2,6', '--concurrency', '40', '--iterations=12', '--no-vps-ssh']);
  assert.equal(opts.target, 'both');
  assert.equal(opts.concurrency, 40);
  assert.equal(opts.iterations, 12);
  assert.equal(opts.vpsSsh, false);
  assert.deepEqual(parseScenarioList(opts.scenarios, ['stage-vps', 'stage-cf']), [1, 2, 6]);
  assert.deepEqual(parseScenarioList(null, ['docker']), [3, 4, 5]);
  assert.deepEqual(parseScenarioList(null, ['stage-vps']), [1, 2, 3]);
  assert.deepEqual(parseScenarioList(null, ['stage-cf']), [1, 2, 6]);
  assert.throws(() => parseScenarioList('0,7', ['docker']), /Invalid --scenarios/);
  assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown CLI option/);
});
