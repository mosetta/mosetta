#!/usr/bin/env node
/**
 * Downloads the latest `e2e-stage-stage-vps` and `e2e-stage-stage-cf` workflow artifacts
 * from GitHub Actions (using GITHUB_TOKEN with `actions: read`) so the Quality Dashboard
 * displays real 3-adapter parity matrices, stage summaries, and sanitized Playwright reports.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOSETTA_ROOT = path.resolve(HERE, '../..');

function copyDirIfExists(src, dst) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(dst, { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
  return true;
}

async function fetchLatestStageArtifact({ repo, token, stage, parityDir, stagesDir, playwrightBase }) {
  const artifactName = `e2e-stage-${stage}`;
  const listUrl = `https://api.github.com/repos/${repo}/actions/artifacts?name=${encodeURIComponent(artifactName)}&per_page=10`;
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'user-agent': 'mosetta-quality-dashboard',
  };
  const res = await fetch(listUrl, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    console.warn(`fetchStageArtifacts: list ${artifactName} returned HTTP ${res.status}`);
    return;
  }
  const data = await res.json();
  const artifact = (data.artifacts ?? []).find((a) => !a.expired);
  if (!artifact) {
    console.warn(`fetchStageArtifacts: no active ${artifactName} artifact found`);
    return;
  }
  const dl = await fetch(artifact.archive_download_url, { headers, redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  if (!dl.ok) {
    console.warn(`fetchStageArtifacts: download ${artifactName} (${artifact.id}) returned HTTP ${dl.status}`);
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mosetta-art-${stage}-`));
  try {
    const zipPath = path.join(tmpDir, 'artifact.zip');
    fs.writeFileSync(zipPath, Buffer.from(await dl.arrayBuffer()));
    const extractDir = path.join(tmpDir, 'out');
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync('unzip', ['-q', '-o', zipPath, '-d', extractDir]);

    // Locate files regardless of whether actions/upload-artifact preserved tools/e2e-canary/ prefix
    const findFile = (name) => {
      const stack = [extractDir];
      while (stack.length) {
        const cur = stack.pop();
        for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, ent.name);
          if (ent.isDirectory()) stack.push(full);
          else if (ent.name === name) return full;
        }
      }
      return null;
    };

    const paritySrc = findFile(`parity-${stage}.json`);
    if (paritySrc) {
      fs.mkdirSync(parityDir, { recursive: true });
      fs.copyFileSync(paritySrc, path.join(parityDir, `parity-${stage}.json`));
      console.log(`fetchStageArtifacts: extracted parity-${stage}.json (artifact #${artifact.id})`);
    }
    const summarySrc = findFile('stage-summary.json');
    if (summarySrc) {
      fs.mkdirSync(stagesDir, { recursive: true });
      fs.copyFileSync(summarySrc, path.join(stagesDir, `${stage}-summary.json`));
      console.log(`fetchStageArtifacts: extracted ${stage}-summary.json`);
    }
    const pwIndex = findFile('index.html');
    if (pwIndex && pwIndex.includes('playwright-report-sanitized')) {
      const pwSrcDir = path.dirname(pwIndex);
      copyDirIfExists(pwSrcDir, path.join(playwrightBase, stage));
      console.log(`fetchStageArtifacts: extracted sanitized Playwright report for ${stage}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const token = process.env.GITHUB_TOKEN || '';
  if (!token) {
    console.warn('fetchStageArtifacts: GITHUB_TOKEN not set; skipping remote artifact download');
    return;
  }
  const repo = process.env.GITHUB_REPOSITORY || 'mosetta/mosetta';
  const parityDir = path.join(MOSETTA_ROOT, 'reports/parity');
  const stagesDir = path.join(MOSETTA_ROOT, 'reports/stages');
  const playwrightBase = path.join(MOSETTA_ROOT, 'dist-pages/quality/reports/playwright');
  for (const stage of ['stage-vps', 'stage-cf']) {
    try {
      await fetchLatestStageArtifact({ repo, token, stage, parityDir, stagesDir, playwrightBase });
    } catch (err) {
      console.warn(`fetchStageArtifacts: ${stage} error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
