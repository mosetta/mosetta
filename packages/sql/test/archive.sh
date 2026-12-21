#!/usr/bin/env bash
# Verify the published file set and self-contained resolution outside the monorepo.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${MOSETTA_SQL_BINARY:?}" "${MOSETTA_SQL_SHA256:?}"
out=$(mktemp -d "${TMPDIR:-/tmp}/mosetta-sql-archive.XXXXXXXX")
trap 'find "$out" -depth -delete' EXIT
out=$(cd "$out" && pwd -P)
npm pack --silent --ignore-scripts --pack-destination "$out"
cd "$out"
mkdir -p node_modules/@mosetta/sql
tar -xzf ./*.tgz -C node_modules/@mosetta/sql --strip-components=1
for file in src/sql.d.mts native/build.sh native/addon/Cargo.lock native/patches/01-local-sql.patch; do
  test -s "node_modules/@mosetta/sql/$file"
done
test ! -d node_modules/@mosetta/sql/test
test -z "$(find node_modules -name '*.node' -print)"
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { createServer } from '@mosetta/sql';
const server = await createServer({ path: 'scratch' });
try {
  const db = await server.createDatabase('shop');
  assert.deepEqual((await db.execute('select ?', [42n])).rows, [[42n]]);
} finally { await server.close(); }
JS
