import assert from 'node:assert/strict';
import { ClickHouseTelemetryStore } from '../../../../packages/telemetry/src/clickhouse';
import { TelemetryQueryEngine } from '../../../../packages/telemetry/src/query';
import { TelemetrySanitizer } from '../../../../packages/telemetry/src/sanitize';

const { TEST_CLICKHOUSE_URL, CLICKHOUSE_DATABASE, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD } = process.env;
const projectId = 'pm0059-test';
const minute = 60_000;
const day = 24 * 60 * minute;
const now = Number(process.env.TEST_NOW);
const iso = (time) => new Date(time).toISOString();
const store = new ClickHouseTelemetryStore({
  url: TEST_CLICKHOUSE_URL,
  database: CLICKHOUSE_DATABASE,
  username: CLICKHOUSE_USER,
  password: CLICKHOUSE_PASSWORD,
  rollupRetentionDays: 180,
  asyncInsert: false,
});

function event(name, timestamp, attrs = {}) {
  const value = TelemetrySanitizer.normalizeEvent({
    name, projectId, traceId: name, ts: iso(timestamp), route: '/migration', stage: 'client', attrs,
  }, {}, timestamp);
  assert.ok(value);
  return value;
}

async function mql() {
  const result = await TelemetryQueryEngine.runBatch(store, {
    projectId,
    nowMs: now,
    queries: [
      { id: 'events', q: '', from: iso(now - 60 * minute), to: iso(now) },
      { id: 'rollups', q: '| count by route', from: iso(now - 180 * day), to: iso(now - 175 * day) },
    ],
  });
  return result.results.map((entry) => {
    assert.ok('dataset' in entry, JSON.stringify(entry));
    return entry.dataset;
  });
}

async function seed() {
  await store.writeBatch([
    event('first-event', now - 3 * minute, { stack: 'at test (dist.js:1:1)' }),
    event('old-event', now - 179 * day),
  ]);
  const [raw] = await mql();
  const hash = raw.rows[0]?.stackHash;
  assert.ok(hash);
  await store.writeSymbolicatedStacks([{
    projectId, stackHash: hash, resolvedStack: 'at test (src.ts:2:1)',
    tileBrand: '', tileName: '', tileVersion: '', tileSide: '',
    topFile: 'src.ts', topLine: 2, topCol: 1, topFunction: 'test',
    status: 'ok', symbolicatedAt: iso(now),
  }]);
}

async function snapshot(expected) {
  const [raw, rollups] = await mql();
  assert.equal(raw.meta.source, 'raw');
  assert.equal(rollups.meta.source, 'rollup');
  assert.deepEqual(raw.rows.map((row) => row.name).sort(), ['first-event', ...expected].sort());
  assert.equal(raw.rows.find((row) => row.name === 'first-event')?.symbolicated?.topFile, 'src.ts');
  assert.deepEqual(rollups.rows, [{ route: '/migration', count: 1 }]);
  console.log(JSON.stringify({ raw, rollups }));
}

switch (process.argv[2]) {
  case 'seed':
    await seed();
    break;
  case 'append':
    await store.writeBatch([event('second-event', now - 2 * minute)]);
    break;
  case 'after-restore':
    await store.writeBatch([event('third-event', now - minute)]);
    await snapshot(['second-event', 'third-event']);
    break;
  case 'snapshot':
    await snapshot(process.argv.slice(3));
    break;
  default:
    throw new Error('Unknown telemetry fixture action.');
}
