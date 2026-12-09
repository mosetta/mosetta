#!/usr/bin/env node
// Reproducible microbenchmark and bundle-size measurement for standalone @mosetta/di.
// Usage: node tools/di-site/bench.mjs [--out tools/di-site/benchmark-results.json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildDiPackage } from '../../packages/di/scripts/build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function measure(label, iterations, fn) {
  const warmup = Math.min(500, Math.max(20, Math.floor(iterations / 10)));
  for (let i = 0; i < warmup; i += 1) fn(i);

  const t0 = performance.now();
  for (let i = 0; i < iterations; i += 1) fn(i);
  const elapsedMs = performance.now() - t0;

  return {
    label,
    iterations,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    usPerOp: Number(((elapsedMs * 1000) / iterations).toFixed(3)),
    opsPerSec: Math.round((iterations / elapsedMs) * 1000),
  };
}

export async function runDiBenchmarks() {
  const buildStats = buildDiPackage();
  const di = await import(pathToFileURL(buildStats.outFile).href);
  const {
    BlockScope,
    DiContainer,
    DiInject,
    DiScope,
    DiService,
    GlobalScope,
    MultiDiToken,
    SingleDiToken,
  } = di;

  // 1. Scope depth O(D) scaling
  const scopeDepthScaling = [];
  let current = GlobalScope.singleton();
  for (let depth = 1; depth <= 50; depth += 1) {
    const t0 = performance.now();
    current = new BlockScope(current);
    const createMs = performance.now() - t0;
    if ([1, 5, 10, 17, 20, 30, 50].includes(depth)) {
      scopeDepthScaling.push({
        depth,
        scopeIdLength: current.scopeId.length,
        createUs: Number((createMs * 1000).toFixed(2)),
      });
    }
  }

  const benchmarks = [];

  // 2. inScopeOf
  let scopeD10 = GlobalScope.singleton();
  for (let i = 0; i < 10; i += 1) scopeD10 = new BlockScope(scopeD10);
  benchmarks.push(measure('inScopeOf(GlobalScope) @ depth 10', 100_000, () => {
    scopeD10.inScopeOf(GlobalScope);
  }));

  // 3. getByToken global singleton
  {
    const container = new DiContainer();
    const T = new SingleDiToken('@mosetta/bench/global');
    class GlobalSvc { value = 1; }
    DiService(T)(GlobalSvc);
    container.registerServices(GlobalSvc);
    container.getByToken(T);
    benchmarks.push(measure('getByToken(global singleton)', 200_000, () => {
      container.getByToken(T);
    }));
  }

  // 4. getByToken scoped class + scoped value + lazy factory @ depth 10
  {
    const container = new DiContainer();
    const T_SVC = new SingleDiToken('@mosetta/bench/scoped-svc');
    const T_VAL = new SingleDiToken('@mosetta/bench/scoped-val');
    const T_FAC = new SingleDiToken('@mosetta/bench/scoped-fac');
    const T_ABS = new SingleDiToken('@mosetta/bench/absent');
    class ScopedSvc { value = 1; }
    DiService(T_SVC)(ScopedSvc);
    DiScope(BlockScope)(ScopedSvc);
    container.registerServices(ScopedSvc);

    let s = GlobalScope.singleton();
    const chain = [];
    for (let i = 0; i < 10; i += 1) {
      s = new BlockScope(s);
      container.registerScope(s);
      chain.push(s);
    }
    container.registerValueOfToken(T_VAL, 42, chain[0]);
    container.registerFactory(T_FAC, () => ({ ok: true }), chain[0]);
    const leaf = chain[chain.length - 1];
    container.getByToken(T_SVC, leaf);
    container.getByToken(T_VAL, leaf);
    container.getByToken(T_FAC, leaf);

    benchmarks.push(measure('getByToken(scoped class @ depth 10)', 100_000, () => {
      container.getByToken(T_SVC, leaf);
    }));
    benchmarks.push(measure('getByToken(scoped value @ depth 10)', 100_000, () => {
      container.getByToken(T_VAL, leaf);
    }));
    benchmarks.push(measure('getByToken(cached factory @ depth 10)', 100_000, () => {
      container.getByToken(T_FAC, leaf);
    }));
    benchmarks.push(measure('tryGetByToken(absent token @ depth 10)', 100_000, () => {
      container.tryGetByToken(T_ABS, leaf);
    }));
  }

  // 5. getManyByToken
  {
    const container = new DiContainer();
    const M = new MultiDiToken('@mosetta/bench/multi');
    container.registerValueOfMultiToken(M, 'a');
    container.registerValueOfMultiToken(M, 'b');
    container.registerValueOfMultiToken(M, 'c');
    container.getManyByToken(M);
    benchmarks.push(measure('getManyByToken(3 items)', 50_000, () => {
      container.getManyByToken(M);
    }));
  }

  // 6. disposeScope among 1,000 sibling scopes
  {
    const container = new DiContainer();
    const T = new SingleDiToken('@mosetta/bench/dispose');
    const roots = [];
    for (let i = 0; i < 1000; i += 1) {
      const s = new BlockScope(GlobalScope.singleton());
      container.registerScope(s);
      container.registerValueOfToken(T, i, s);
      container.getByToken(T, s);
      roots.push(s);
    }
    const t0 = performance.now();
    for (let i = 0; i < 200; i += 1) {
      container.disposeScope(roots[i]);
    }
    const elapsedMs = performance.now() - t0;
    benchmarks.push({
      label: 'disposeScope (200 of 1,000 sibling scopes)',
      iterations: 200,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      usPerOp: Number(((elapsedMs * 1000) / 200).toFixed(3)),
      opsPerSec: Math.round((200 / elapsedMs) * 1000),
    });
  }

  // 7. Static validate() on 20-service DAG (0 instantiations)
  {
    const container = new DiContainer();
    const tokens = Array.from({ length: 20 }, (_, i) => new SingleDiToken(`@mosetta/bench/node-${i}`));
    container.registerValueOfToken(tokens[0], 'root');
    for (let i = 1; i < tokens.length; i += 1) {
      class NodeSvc {}
      DiService(tokens[i])(NodeSvc);
      DiInject(tokens[i - 1])(NodeSvc, undefined, 0);
      container.registerServices(NodeSvc);
    }
    benchmarks.push(measure('validate() 20-service DAG (0 instantiations)', 5_000, () => {
      const res = container.validate();
      if (!res.valid) throw new Error('Expected valid DAG');
    }));
  }

  return {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${os.platform()}/${os.arch()}`,
    bundle: {
      rawBytes: buildStats.rawBytes,
      minifiedBytes: buildStats.minifiedBytes,
      gzipBytes: buildStats.gzipBytes,
      runtimeDependencies: 0,
    },
    scopeDepthScaling,
    benchmarks,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 && args[outIdx + 1]
    ? path.resolve(args[outIdx + 1])
    : path.join(HERE, 'benchmark-results.json');

  const report = await runDiBenchmarks();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log(`@mosetta/di bundle: ${report.bundle.rawBytes} B raw | ${report.bundle.minifiedBytes} B min | ${report.bundle.gzipBytes} B gzip | 0 runtime deps`);
  console.log('\nScope.scopeId O(D) growth:');
  console.table(report.scopeDepthScaling);
  console.log('\nThroughput benchmarks:');
  console.table(report.benchmarks);
  console.log(`Saved benchmark results to ${outPath}`);
}
