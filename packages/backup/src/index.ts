// Architectural invariants for @mosetta/backup:
// - Two open archive formats:
//   1. `mosetta-backup-v2` (full instance): per-snapshot SHA-256 objects, sharded sqld dumps, integrity checks
//      and optional AES-256-GCM / HKDF-SHA256 encrypted `env.enc`. v1 remains readable.
//   2. `mosetta-site-v2` (single-site portability): `.tar.gz` with per-file SHA-256 checksums,
//      strictly excluding `SECRETS_KEY`, host env, and other projects' data.
// - Content blob garbage collection runs ONLY via explicit `--prune-blobs` — NEVER as a background
//   task during restore/import so in-flight or partial restores cannot lose referenced blobs.
export * from './runtime';

export { runBackupCli } from './cli';
export { parseCliArgs, parseDotEnv } from './cliConfig';
export type { IParsedCliArgs } from './cliConfig';
