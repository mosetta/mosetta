#!/usr/bin/env bash
# Verify the published file set and self-contained resolution outside the monorepo.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${MOSETTA_SQL_BINARY:?}" "${MOSETTA_SQL_SHA256:?}"
out=$(mktemp -d "${TMPDIR:-/tmp}/mosetta-sql-archive.XXXXXXXX")
trap 'find "$out" -depth -delete' EXIT
out=$(cd "$out" && pwd -P)
npm pack --offline --silent --ignore-scripts --pack-destination "$out"
cd "$out"
# Extract only the wrapper, with no registry access or optional dependencies.
mkdir -p node_modules/@mosetta/sql
tar -xzf ./*.tgz -C node_modules/@mosetta/sql --strip-components=1
for file in src/sql.d.mts src/sqlite.d.mts native/build.sh native/addon/Cargo.lock native/patches/01-local-sql.patch; do
  test -s "node_modules/@mosetta/sql/$file"
done
test ! -d node_modules/@mosetta/sql/test
test -z "$(find node_modules -name '*.node' -print)"
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from '@mosetta/sql';
import { openSqlite } from '@mosetta/sql/sqlite';
import { prepareTransfer } from '@mosetta/sql/transfer';
const metadata = JSON.parse(readFileSync('node_modules/@mosetta/sql/package.json', 'utf8'));
if (metadata.optionalDependencies) {
  const manifest = JSON.parse(readFileSync('node_modules/@mosetta/sql/src/artifacts.json', 'utf8'));
  for (const [name, version] of Object.entries(metadata.optionalDependencies)) {
    const artifact = manifest[name.slice('@mosetta/sql-'.length)];
    assert.equal(artifact.name, name);
    assert.equal(artifact.version, version);
    assert.match(artifact.files['sqld.node'], /^[a-f0-9]{64}$/);
  }
}
assert.ok(await prepareTransfer({ path: 'destination' }));
const local = openSqlite(':memory:');
try { assert.deepEqual(local.sql.exec('select 42 as value').one(), { value: 42 }); }
finally { local.close(); }
for (const engine of ['libsql', 'sqlite']) {
  const server = await createServer({ path: 'scratch-' + engine, engine });
  try {
    assert.equal(server.engine, engine);
    const db = await server.createDatabase('shop');
    assert.deepEqual((await db.execute('select ?', [42n])).rows, [[42n]]);
  } finally { await server.close(); }
}
JS
