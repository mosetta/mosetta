// The builder's image: `pnpm deploy` lays the builder out with its production dependencies (the
// workspace's packages copied in, nothing linked) in a fresh directory beside the Dockerfile, and
// wrangler builds it for linux/amd64 — with --push, into the account's registry as
// `mosetta-builder:<version of this package>`, the name the API's Worker runs it by.
//
//   node apps/builder/image.mjs [--push]          (Docker running; WRANGLER — wrangler's path)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'));
const push = process.argv.includes('--push');
const out = path.join(os.tmpdir(), 'mosetta-builder-image');

fs.rmSync(out, { recursive: true, force: true });
const run = (cmd, args, cwd = here) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
run('pnpm', ['--filter', '@mosetta/builder', 'deploy', '--prod', out]);
// what the image runs is the server and its dependencies; the image script stays out
fs.rmSync(path.join(out, 'image.mjs'), { force: true });
const tag = `mosetta-builder:${version}`;
run(process.env.WRANGLER ?? 'wrangler', ['containers', 'build', out, '-t', tag, ...(push ? ['--push'] : [])]);
console.log(`${push ? 'pushed' : 'built'} ${tag} from ${out}`);
