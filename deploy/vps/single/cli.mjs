import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

function input(prompt) {
  const tty = process.stdin.isTTY;
  if (tty) {
    process.stderr.write(prompt);
    if (spawnSync('stty', ['-echo'], { stdio: 'inherit' }).status !== 0) throw new Error('Cannot hide input');
  }
  try {
    if (!tty) return readFileSync(0, 'utf8').replace(/\r?\n$/, '');
    const bytes = [];
    const ch = Buffer.alloc(1);
    while (process.getBuiltinModule('fs').readSync(0, ch) && ch[0] !== 10) bytes.push(ch[0]);
    return Buffer.from(bytes).toString();
  } finally {
    if (tty) {
      spawnSync('stty', ['echo'], { stdio: 'inherit' });
      process.stderr.write('\n');
    }
  }
}

const [command, email, issuer, subject] = process.argv.slice(2);
let body;
if (command === 'reset-password' && email) body = JSON.stringify({ email, password: input('New password: ') });
else if (command === 'link-oidc' && email && issuer && subject) body = JSON.stringify({ email, issuer, subject });
else if (command === 'configure') body = input('Config patch (JSON): ');
else if (!['config', 'status'].includes(command)) {
  console.error('Usage: mosetta-vps status | config | configure | reset-password EMAIL | link-oidc EMAIL ISSUER SUBJECT');
  process.exit(1);
}
const secret = readFileSync('/run/mosetta.token', 'utf8');
const response = await fetch('http://127.0.0.1:9002/' + (command === 'configure' ? 'config' : command), {
  method: body ? 'POST' : 'GET', body, headers: { authorization: 'Bearer ' + secret },
});
console.log(await response.text());
if (!response.ok) process.exitCode = 1;
