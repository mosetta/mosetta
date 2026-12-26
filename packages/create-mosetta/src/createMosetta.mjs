import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CREATE_MOSETTA_HELP = [
  'Usage: npm create mosetta@latest [dir] [--template starter|blank|blog] [--site <url>] [--sandbox] [--yes]',
  '',
  'Create a new Mosetta project with portable tiles, SSR pages, and local dev setup.',
  '',
  'Options:',
  '  --template <name>   Project template: starter (default), blank, or blog',
  '  --site <url>        Link the new palette repository to an existing Mosetta site URL',
  '  --sandbox           Skip site linking and configure an offline sandbox (CI / offline)',
  '  --yes, -y           Accept default choices without interactive prompts',
  '  --help, -h          Show this help message',
  '',
  'Examples:',
  '  npm create mosetta@latest my-site',
  '  npm create mosetta@latest my-palette -- --site https://my-site.mosetta.link --yes',
  '  pnpm create mosetta my-site --template blog --sandbox --yes',
].join('\n');

export function resolveMosettaBin(fromUrl = import.meta.url) {
  try {
    const require = createRequire(fromUrl);
    const pkgPath = require.resolve('@mosetta/cli/package.json');
    return path.join(path.dirname(pkgPath), 'bin', 'mosetta.mjs');
  } catch {
    const fromDir = typeof fromUrl === 'string' && !fromUrl.startsWith('file:')
      ? path.dirname(fromUrl)
      : path.dirname(fileURLToPath(fromUrl));
    return path.resolve(fromDir, '..', '..', 'cli', 'bin', 'mosetta.mjs');
  }
}

export function buildInitArgv(argv = []) {
  const input = Array.isArray(argv) ? argv : [];
  if (input[0] === '--help' || input[0] === '-h') {
    return { help: true, args: [] };
  }
  const rest = input[0] === 'init' ? input.slice(1) : [...input];
  return { help: false, args: ['init', ...rest] };
}

/**
 * @param {string[]} [argv]
 * @param {{
 *   binPath?: string,
 *   execPath?: string,
 *   stdio?: import('node:child_process').StdioOptions,
 *   stdout?: { write(chunk: string): unknown },
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 * }} [options]
 * @returns {Promise<number>}
 */
export async function runCreateMosetta(
  argv = process.argv.slice(2),
  {
    binPath,
    execPath = process.execPath,
    stdio = 'inherit',
    stdout = process.stdout,
    cwd = process.cwd(),
    env = process.env,
  } = {},
) {
  const { help, args } = buildInitArgv(argv);
  if (help) {
    stdout.write(`${CREATE_MOSETTA_HELP}\n`);
    return 0;
  }

  const targetBin = binPath ?? resolveMosettaBin();

  return await new Promise((resolve, reject) => {
    const child = spawn(execPath, [targetBin, ...args], {
      cwd,
      env,
      stdio,
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}
