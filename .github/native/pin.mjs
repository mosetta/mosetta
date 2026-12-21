// Consume the receipts from the successful native workflow before releasing the wrappers.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const input = JSON.parse(readFileSync(new URL('./inputs.json', import.meta.url)));
for (const pkg of ['isolate', 'sql']) {
  const root = join('packages', pkg);
  const file = join(root, 'package.json');
  const manifest = JSON.parse(readFileSync(file));
  const artifacts = {};
  const deps = {};
  for (const target of ['linux-x64', 'linux-arm64', 'darwin-arm64']) {
    const entry = JSON.parse(readFileSync(join(process.argv[2], 'native-' + target, pkg + '.json')));
    assert.equal(entry.name, '@mosetta/' + pkg + '-' + target);
    assert.equal(entry.version, input[pkg].version);
    const files = pkg === 'sql' ? ['sqld.node'] : target.startsWith('linux') ? ['workerd', 'workerd.guard'] : ['workerd'];
    assert.deepEqual(Object.keys(entry.files).sort(), files);
    for (const f of files) assert.match(entry.files[f], /^[0-9a-f]{64}$/);
    deps[entry.name] = entry.version;
    artifacts[target] = entry;
  }
  manifest.optionalDependencies = deps;
  writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(root, 'src/artifacts.json'), JSON.stringify(artifacts, null, 2) + '\n');
}
