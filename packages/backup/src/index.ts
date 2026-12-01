// Architectural invariants for @mosetta/backup:
// - Two open archive formats:
//   1. `mosetta-backup-v1` (full instance): 4 S3 buckets + `sqld GET /dump` + `PRAGMA integrity_check`
//      verification + optional AES-256-GCM / HKDF-SHA256 encrypted `env.enc`.
//   2. `mosetta-site-v1` (single-site portability): `.tar.gz` with per-file SHA-256 checksums,
//      strictly excluding `SECRETS_KEY`, host env, and other projects' data.
// - Content blob garbage collection runs ONLY via explicit `--prune-blobs` — NEVER as a background
//   task during restore/import so in-flight or partial restores cannot lose referenced blobs.
export * from './runtime';

export { runBackupCli } from './cli';
export { parseCliArgs, parseDotEnv } from './cliConfig';
export type { IParsedCliArgs } from './cliConfig';
