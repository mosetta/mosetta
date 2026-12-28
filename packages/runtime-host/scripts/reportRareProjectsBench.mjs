#!/usr/bin/env node
/**
 * Report generator for PM-0186 rare-project benchmark NDJSON outputs.
 * Supports streaming per-phase CSV (`--phases`), aggregate CSV (`--format csv`),
 * Markdown comparison (`--format md`), and structured JSON (`--format json`).
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import {
  buildProfileComparison,
  CSV_COLUMNS,
  formatCsvReport,
  formatCsvRow,
  formatJsonReport,
  formatMarkdownReport,
  summarizePhaseRecord,
} from './rareProjectsMetrics.mjs';

function parseArgs(argv) {
  const opts = { format: 'csv', phases: false, outPath: null, files: [], help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--phases') opts.phases = true;
    else if (arg === '--format') {
      i += 1;
      if (i >= argv.length) throw new Error('Missing value for --format');
      opts.format = argv[i];
    } else if (arg === '--out') {
      i += 1;
      if (i >= argv.length) throw new Error('Missing value for --out');
      opts.outPath = argv[i];
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      opts.files.push(arg);
    }
  }
  if (!opts.help && !['csv', 'md', 'json'].includes(opts.format)) {
    throw new Error(`Unsupported --format: ${opts.format} (expected csv, md, or json)`);
  }
  return opts;
}

function printUsage() {
  console.log([
    'PM-0186 rare-project benchmark report generator',
    '',
    'Usage:',
    '  node packages/runtime-host/scripts/reportRareProjectsBench.mjs [--format csv|md|json] [--phases] [--out <path>] <file1.ndjson> [file2.ndjson ...]',
  ].join('\n'));
}

/** Stream NDJSON files and yield summarized phase rows without loading all raw samples into memory. */
export async function* streamPhaseSummaries(files) {
  for (const file of files) {
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let lineNo = 0;
    for await (const line of rl) {
      lineNo += 1;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`Malformed JSON at line ${lineNo}: ${err instanceof Error ? err.message : String(err)}`);
      }
      yield summarizePhaseRecord(parsed);
    }
  }
}

export async function generateReportFromFiles(options) {
  const { files, format = 'csv', phases = false, outPath = null } = options;
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Expected at least one NDJSON input file');
  }

  if (phases && format === 'csv') {
    const outStream = outPath ? fs.createWriteStream(outPath, { encoding: 'utf8' }) : null;
    const writeLine = (line) => {
      if (outStream) outStream.write(`${line}\n`);
      else process.stdout.write(`${line}\n`);
    };
    writeLine(CSV_COLUMNS.join(','));
    let count = 0;
    for await (const summary of streamPhaseSummaries(files)) {
      writeLine(formatCsvRow(summary));
      count += 1;
    }
    if (outStream) {
      await new Promise((resolve, reject) => {
        outStream.end((err) => (err ? reject(err) : resolve()));
      });
    }
    return { count, output: null };
  }

  const summaries = [];
  for await (const summary of streamPhaseSummaries(files)) {
    summaries.push(summary);
  }
  const comparison = buildProfileComparison(summaries);
  const output = format === 'md'
    ? formatMarkdownReport(summaries, comparison)
    : format === 'json'
      ? formatJsonReport(summaries, comparison)
      : formatCsvReport(summaries);

  if (outPath) fs.writeFileSync(outPath, output, 'utf8');
  return { count: summaries.length, output, summaries, comparison };
}

async function runCli() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }
  const result = await generateReportFromFiles(opts);
  if (!opts.outPath && result.output !== null) {
    process.stdout.write(result.output);
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
