import { SqlScriptSplitter } from '@mosetta/sqlite-http';
import { BackupIntegrityError } from './errors';

// Keep people, roles, grant history, and invitation references. Ephemeral credentials never leave the installation.
const TRANSIENT = new Set([
  'browser_session', 'browser_login', 'access_tokens', 'oidc_attempts', 'identity_authorization_requests',
  'identity_codes', 'sign_in_requests', 'identity_device_attempts', 'identity_devices', 'identity_refresh',
]);
const COMMENTS = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/;
const INSERT = /^(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+(?:(?:main|"main")\s*\.\s*)?(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|'([^']+)'|([\w$]+))/i;
const SESSIONS = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`\[']?identity_sessions\b/i;
const REVOKE = 'UPDATE identity_sessions SET revoked_at = unixepoch() WHERE revoked_at IS NULL';

function terminateSqlStatement(statement: string): string {
  const lastLine = statement.slice(statement.lastIndexOf('\n') + 1);
  // Keep `;` outside a trailing `--` line comment after SqlScriptSplitter trims the newline.
  return lastLine.includes('--') ? `${statement}\n;` : `${statement};`;
}

/** Filter complete SQLite dump statements, including multiline literals and trigger bodies. Never rewrite site databases. */
export function registryRecoveryDump(bytes: Uint8Array): Uint8Array {
  const kept: string[] = [];
  let revoke = false;
  for (const statement of SqlScriptSplitter.split(new TextDecoder().decode(bytes))) {
    const sql = statement.replace(COMMENTS, '');
    if (/^(INSERT|REPLACE)\b/i.test(sql)) {
      const target = INSERT.exec(sql)?.slice(1).find(Boolean);
      if (!target) throw new BackupIntegrityError('Unrecognized INSERT in registry dump');
      const table = target.toLowerCase();
      if (TRANSIENT.has(table)) continue;
      if (table === 'identity_sessions') revoke = true;
    }
    if (SESSIONS.test(sql)) revoke = true;
    if (sql === REVOKE) continue;
    if (revoke && /^(COMMIT|END)(?:\s+TRANSACTION)?\s*$/i.test(sql)) {
      kept.push(REVOKE);
      revoke = false;
    }
    kept.push(statement);
  }
  if (revoke) kept.push(REVOKE);
  if (kept.length === 0) return new Uint8Array();
  return new TextEncoder().encode(`${kept.map(terminateSqlStatement).join('\n')}\n`);
}
