#!/usr/bin/env node
// The code a stage serves, read from the `server-timing` header of its landing. A self-hosted stage
// answers from more than one node, so this is the set of `code=` descriptors seen over several
// requests. A canary that ran while the set changed reports two builds, not one.
//
// Usage:
//   node scripts/stageCode.mjs <stage-cf|stage-vps>               print { target, at, codes }
//   node scripts/stageCode.mjs --diff <before.json> <after.json>  warn in the job log when the code changed
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const LANDING = { 'stage-cf': 'https://mosetta.dev', 'stage-vps': 'https://mosetta.link' };
const PROBES = 4;
const PAUSE_MS = 500;

/** the `code=` descriptors of one Server-Timing header */
export function codesOf(serverTiming) {
  const codes = [];
  for (const [, descriptor] of serverTiming.matchAll(/desc="([^"]*)"/g)) {
    const code = /(?:^|\s)code=(\S+)/.exec(descriptor)?.[1];
    if (code) codes.push(code);
  }
  return codes;
}

/** whether two records name the same code on every node */
export function sameCode(before, after) {
  return JSON.stringify(before?.codes) === JSON.stringify(after?.codes);
}

export async function stageCode(target, { fetchImpl = fetch, probes = PROBES, pause = PAUSE_MS } = {}) {
  const origin = LANDING[target];
  if (!origin) throw new Error(`Unsupported target "${target}" (expected "stage-cf" or "stage-vps")`);
  const at = new Date().toISOString();
  const codes = new Set();
  try {
    for (let probe = 0; probe < probes; probe += 1) {
      if (probe > 0) await new Promise((resolve) => setTimeout(resolve, pause));
      const response = await fetchImpl(`${origin}/`, { headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(30_000) });
      await response.arrayBuffer();
      for (const code of codesOf(response.headers.get('server-timing') ?? '')) codes.add(code);
    }
  } catch (error) {
    // A stage that cannot be read is reported as such; the suites decide whether it works.
    return { target, at, codes: [], unreadable: error instanceof Error ? error.message : String(error) };
  }
  return { target, at, codes: [...codes].sort() };
}

function readRecord(file) {
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!record || !Array.isArray(record.codes)) throw new Error(`${file} is not a stage code record`);
  return record;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [first, second, third] = process.argv.slice(2);
  if (first === '--diff') {
    if (!second || !third) throw new Error('usage: stageCode.mjs --diff <before.json> <after.json>');
    const before = readRecord(second);
    const after = readRecord(third);
    const unreadable = [before, after].filter((record) => record.unreadable);
    const changed = unreadable.length === 0 && !sameCode(before, after);
    if (unreadable.length > 0) {
      console.log(`::warning::The code of ${after.target} could not be read around the suites: ${unreadable.map((record) => record.unreadable).join('; ')}.`);
    } else if (changed) {
      console.log(`::warning::The code of ${after.target} changed while this canary ran. Before: ${before.codes.join(' | ') || 'none'}. After: ${after.codes.join(' | ') || 'none'}. A redeploy or a palette release overlapped the suites.`);
    }
    console.log(JSON.stringify({ changed, unreadable: unreadable.length, before: before.codes, after: after.codes }));
  } else {
    console.log(JSON.stringify(await stageCode(first)));
  }
}
