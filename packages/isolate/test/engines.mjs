import { test } from 'node:test';

export function eachEngine(name, run) {
  test('node: ' + name, t => run({ engine: 'node' }, t));
  const binary = process.env.MOSETTA_WORKERD_BINARY;
  const sha256 = process.env.MOSETTA_WORKERD_SHA256;
  test('workerd: ' + name, { skip: !binary && !sha256 }, t => run({ binary, sha256, engine: 'workerd' }, t));
}
