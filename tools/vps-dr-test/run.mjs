#!/usr/bin/env node
/**
 * End-to-end Disaster Recovery test for the compact embedded-SQL VPS Docker Compose stack:
 *   up -> populate real data -> backup -> verify -> down -v & wipe -> restore -> verify -> teardown
 *
 * Uses isolated temporary Docker volumes, networks, project name, and ephemeral localhost ports.
 * Never touches stage-vps, stage-cf, prod, or any existing host Docker resources.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BACKUP_BUCKET,
  PLATFORM_DOMAIN,
  PROJECTS_DOMAIN,
  REPO_ROOT,
  VPS_DIR,
  buildBackupImage,
  composeRun,
  detectRuntimeImage,
  docker,
  findFreePort,
  formatDotEnv,
  generateSqlTls,
  initCompactVolumes,
  inspectCleanLogs,
  parseDotEnv,
  sha256Hex,
  startExternalBackupS3,
  stopExternalBackupS3,
  waitForEdgeHealth,
  writeDrComposeOverride,
  writeLocalCaddyfile,
} from './stack.mjs';
import { HostClient, HranaClient, populateAllEntities, verifyRestoredState } from './workload.mjs';

const startedAt = Date.now();
const suffix = crypto.randomBytes(4).toString('hex');
const projectName = `mosetta-dr-${suffix}`;
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `${projectName}-`));
const backupImage = `${projectName}-backup:local`;

const state = {
  externalS3: null,
  volumes: [],
  envFilePath: path.join(tempDir, '.env'),
  overridePath: path.join(tempDir, 'docker-compose.dr-override.yml'),
  caddyfilePath: path.join(tempDir, 'Caddyfile.dr'),
  backupImageBuilt: false,
};

function logStep(step, detail = '') {
  const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`[vps-dr +${sec}s] ${step}${detail ? ` — ${detail}` : ''}`);
}

function randomSecret(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

function runNodeScript(scriptPath, args, extraEnv = {}) {
  execFileSync(process.execPath, [scriptPath, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...extraEnv },
    stdio: 'inherit',
    timeout: 240_000,
  });
}

function buildDrEnvFile(envFilePath, { backupAccessKey, backupSecretKey, backupEncryptionKey }) {
  runNodeScript(path.join(VPS_DIR, 'bootstrap.mjs'), ['--only-init-env', '--env', envFilePath]);
  const existing = parseDotEnv(fs.readFileSync(envFilePath, 'utf8'));
  const merged = {
    ...existing,
    PLATFORM_DOMAIN,
    PROJECTS_DOMAIN,
    S3_ACCESS_KEY_ID: `GK${crypto.randomBytes(12).toString('hex')}`,
    S3_SECRET_ACCESS_KEY: randomSecret(32),
    S3_REGION: 'auto',
    S3_PUBLIC_ENDPOINT: `https://s3.${PLATFORM_DOMAIN}`,
    CODE_PUBLIC_ORIGIN: `https://code.${PLATFORM_DOMAIN}`,
    CDN_PUBLIC_ORIGIN: `https://cdn.${PLATFORM_DOMAIN}`,
    S3_MUTABLE_OBJECTS_SQL: '1',
    SQLD_AUTH_TOKEN: randomSecret(32),
    SQLD_ADMIN_AUTH_TOKEN: randomSecret(32),
    MOSETTA_CLUSTER_TOKEN: randomSecret(32),
    MOSETTA_BUILDER_TOKEN: randomSecret(32),
    CLUSTER_BIND_IP: '127.0.0.1',
    MOSETTA_STORAGE_PATH: '/unused-overridden-by-named-volume',
    MOSETTA_SQL_DATA: '/unused-overridden-by-named-volume',
    MOSETTA_SQL_TLS: '/unused-overridden-by-named-volume',
    MOSETTA_SQL_IMAGE: 'overridden-by-dr-override',
    E2E_SIGN_IN_SECRET: randomSecret(32),
    E2E_SIGN_IN_ALLOWLIST: 'dr-owner@mosetta.localtest',
    OIDC_ISSUER: `https://idp.${PLATFORM_DOMAIN}`,
    OIDC_CLIENT_ID: 'mosetta-dr-test',
    OIDC_CLIENT_SECRET: randomSecret(16),
    BACKUP_S3_ENDPOINT: 'http://backup-s3:9000',
    BACKUP_S3_BUCKET: BACKUP_BUCKET,
    BACKUP_S3_PREFIX: `dr-${suffix}`,
    BACKUP_S3_REGION: 'us-east-1',
    BACKUP_S3_ACCESS_KEY_ID: backupAccessKey,
    BACKUP_S3_SECRET_ACCESS_KEY: backupSecretKey,
    BACKUP_ENCRYPTION_KEY: backupEncryptionKey,
    BACKUP_RETENTION_COUNT: '5',
    BACKUP_RUN_ON_START: '0',
  };
  const text = formatDotEnv(merged);
  fs.writeFileSync(envFilePath, text, { mode: 0o600 });
  return { env: merged, text, sha256: sha256Hex(text) };
}

function removeVolumes(names) {
  for (const name of names) {
    try { docker(['volume', 'rm', '-f', name], { timeout: 30_000 }); } catch {}
  }
}

async function allocatePorts() {
  const [httpPort, edgePort, sqldPort, sqldAdminPort, s3Port] = await Promise.all([
    findFreePort(), findFreePort(), findFreePort(), findFreePort(), findFreePort(),
  ]);
  return { httpPort, edgePort, sqldPort, sqldAdminPort, s3Port };
}

async function main() {
  const runtimeImage = detectRuntimeImage();
  logStep('1/6 Prepare isolated DR stack', `runtime=${runtimeImage}, project=${projectName}`);

  buildBackupImage(backupImage, tempDir);
  state.backupImageBuilt = true;
  writeLocalCaddyfile(state.caddyfilePath);

  const backupAccessKey = `drkey${crypto.randomBytes(8).toString('hex')}`;
  const backupSecretKey = randomSecret(24);
  const backupEncryptionKey = crypto.randomBytes(32).toString('base64');

  state.externalS3 = await startExternalBackupS3({
    projectName,
    accessKeyId: backupAccessKey,
    secretAccessKey: backupSecretKey,
  });
  logStep('External backup S3 ready', `container=${state.externalS3.containerName}, bucket=${BACKUP_BUCKET}`);

  const initialEnv = buildDrEnvFile(state.envFilePath, { backupAccessKey, backupSecretKey, backupEncryptionKey });
  const ports = await allocatePorts();
  const gen1StorageVol = `${projectName}-storage-1`;
  const gen1SqlVol = `${projectName}-sql-1`;
  const gen1TlsVol = `${projectName}-tls-1`;
  state.volumes.push(gen1StorageVol, gen1SqlVol, gen1TlsVol);

  generateSqlTls(runtimeImage, gen1TlsVol, tempDir);
  initCompactVolumes({
    runtimeImage,
    storageVolumeName: gen1StorageVol,
    sqlVolumeName: gen1SqlVol,
  });
  writeDrComposeOverride({
    filePath: state.overridePath,
    caddyfilePath: state.caddyfilePath,
    envFilePath: state.envFilePath,
    runtimeImage,
    backupImage,
    backupNetworkName: state.externalS3.networkName,
    storageVolumeName: gen1StorageVol,
    sqlVolumeName: gen1SqlVol,
    tlsVolumeName: gen1TlsVol,
    ports,
    sqlBootstrap: true,
  });

  composeRun({
    projectName,
    envFilePath: state.envFilePath,
    overridePath: state.overridePath,
    args: ['up', '-d', 'edge-runtime', 'caddy'],
  });
  const healthBefore = await waitForEdgeHealth(ports.edgePort);
  logStep('Initial compact embedded stack healthy', JSON.stringify(healthBefore.embeddedSql));

  // Apply SQL migrations + system project seeds
  runNodeScript(path.join(VPS_DIR, 'bootstrap.mjs'), [
    '--skip-garage', '--skip-health',
    '--env', state.envFilePath,
    '--sqld-url', `http://127.0.0.1:${ports.sqldPort}`,
  ]);
  runNodeScript(path.join(VPS_DIR, 'seed.mjs'), [
    '--env', state.envFilePath,
    '--s3-endpoint', `http://127.0.0.1:${ports.s3Port}`,
    '--sqld-url', `http://127.0.0.1:${ports.sqldPort}`,
  ]);

  logStep('2/6 Populate real user entities via HTTP/API');
  const client = new HostClient(ports.httpPort);
  const hrana = new HranaClient({
    sqldPort: ports.sqldPort,
    sqldAdminPort: ports.sqldAdminPort,
    authToken: initialEnv.env.SQLD_AUTH_TOKEN,
    adminAuthToken: initialEnv.env.SQLD_ADMIN_AUTH_TOKEN,
  });
  const bootstrapTokenPath = path.join(tempDir, '.bootstrap-token');
  const bootstrapToken = fs.existsSync(bootstrapTokenPath) ? fs.readFileSync(bootstrapTokenPath, 'utf8').trim() : null;
  const baseline = await populateAllEntities({ client, hrana, env: initialEnv.env, bootstrapToken });
  logStep('Baseline populated', `projectId=${baseline.projectId}, ssrSha=${baseline.ssrHtmlSha256.slice(0, 12)}`);

  logStep('3/6 Run standard @mosetta/backup snapshot + verify latest');
  const backupOut = composeRun({
    projectName,
    envFilePath: state.envFilePath,
    overridePath: state.overridePath,
    args: ['--profile', 'backup', 'run', '--rm', 'backup', 'backup'],
  });
  const backupResult = JSON.parse(backupOut);
  assert.equal(backupResult.ok, true, `Backup failed: ${backupOut}`);
  assert.equal(backupResult.envEncrypted, true, 'Backup did not encrypt .env');
  assert(backupResult.databases.length >= 2, `Expected >= 2 databases in backup, got ${backupResult.databases.length}`);
  assert(backupResult.objectsTotal > 0, 'Expected non-zero objects in backup');

  const verifyOut = composeRun({
    projectName,
    envFilePath: state.envFilePath,
    overridePath: state.overridePath,
    args: ['--profile', 'backup', 'run', '--rm', 'backup', 'verify', 'latest'],
  });
  const verifyResult = JSON.parse(verifyOut);
  assert.equal(verifyResult.ok, true, `Backup verify failed: ${verifyOut}`);
  assert.equal(verifyResult.envVerified, true, 'Backup verify did not verify env.enc');
  logStep('Backup verified', `snapshot=${backupResult.snapshotId}, dbs=${backupResult.databases.length}, objects=${backupResult.objectsTotal}`);

  logStep('4/6 Simulate total server loss (down -v + wipe volumes & .env)');
  composeRun({
    projectName,
    envFilePath: state.envFilePath,
    overridePath: state.overridePath,
    args: ['--profile', 'backup', 'down', '-v', '--remove-orphans'],
  });
  removeVolumes([gen1StorageVol, gen1SqlVol, gen1TlsVol]);
  fs.rmSync(state.envFilePath, { force: true });
  assert.equal(fs.existsSync(state.envFilePath), false, 'Original .env was not deleted');

  logStep('5/6 Restore from scratch on fresh volumes using backup restore latest --env-out');
  const recoveryEnv = buildDrEnvFile(state.envFilePath, { backupAccessKey, backupSecretKey, backupEncryptionKey });
  assert.notEqual(recoveryEnv.env.SECRETS_KEY, initialEnv.env.SECRETS_KEY, 'Recovery env must use fresh temporary keys');

  const gen2StorageVol = `${projectName}-storage-2`;
  const gen2SqlVol = `${projectName}-sql-2`;
  const gen2TlsVol = `${projectName}-tls-2`;
  state.volumes.push(gen2StorageVol, gen2SqlVol, gen2TlsVol);

  generateSqlTls(runtimeImage, gen2TlsVol, tempDir);
  initCompactVolumes({
    runtimeImage,
    storageVolumeName: gen2StorageVol,
    sqlVolumeName: gen2SqlVol,
  });
  writeDrComposeOverride({
    filePath: state.overridePath,
    caddyfilePath: state.caddyfilePath,
    envFilePath: state.envFilePath,
    runtimeImage,
    backupImage,
    backupNetworkName: state.externalS3.networkName,
    storageVolumeName: gen2StorageVol,
    sqlVolumeName: gen2SqlVol,
    tlsVolumeName: gen2TlsVol,
    ports,
    sqlBootstrap: true,
  });

  composeRun({
    projectName,
    envFilePath: state.envFilePath,
    overridePath: state.overridePath,
    args: ['up', '-d', 'edge-runtime', 'caddy'],
  });
  await waitForEdgeHealth(ports.edgePort);

  const restoredOutDir = path.join(tempDir, 'restored-env');
  fs.mkdirSync(restoredOutDir, { recursive: true });
  const restoreOut = composeRun({
    projectName,
    envFilePath: state.envFilePath,
    overridePath: state.overridePath,
    args: [
      '--profile', 'backup', 'run', '--rm',
      '-v', `${restoredOutDir}:/out`,
      'backup', 'restore', 'latest', '--env-out', '/out/.env',
    ],
  });
  const restoreResult = JSON.parse(restoreOut);
  assert.equal(restoreResult.ok, true, `Restore failed: ${restoreOut}`);
  assert.equal(restoreResult.envDecrypted, true, 'Restore did not decrypt env.enc');
  assert.equal(restoreResult.envWritten, true, 'Restore did not write --env-out');

  const restoredEnvText = fs.readFileSync(path.join(restoredOutDir, '.env'), 'utf8');
  assert.equal(sha256Hex(restoredEnvText), initialEnv.sha256, 'Decrypted .env does not match original .env byte-for-byte');
  const restoredEnv = parseDotEnv(restoredEnvText);

  // Restart compact stack with restored .env and MOSETTA_SQL_BOOTSTRAP=0 (proving restored DB boots cleanly without bootstrap!)
  composeRun({
    projectName,
    envFilePath: state.envFilePath,
    overridePath: state.overridePath,
    args: ['stop', 'edge-runtime', 'caddy'],
  });
  fs.writeFileSync(state.envFilePath, restoredEnvText, { mode: 0o600 });
  writeDrComposeOverride({
    filePath: state.overridePath,
    caddyfilePath: state.caddyfilePath,
    envFilePath: state.envFilePath,
    runtimeImage,
    backupImage,
    backupNetworkName: state.externalS3.networkName,
    storageVolumeName: gen2StorageVol,
    sqlVolumeName: gen2SqlVol,
    tlsVolumeName: gen2TlsVol,
    ports,
    sqlBootstrap: false,
  });
  composeRun({
    projectName,
    envFilePath: state.envFilePath,
    overridePath: state.overridePath,
    args: ['up', '-d', '--force-recreate', 'edge-runtime', 'caddy'],
  });
  const healthAfter = await waitForEdgeHealth(ports.edgePort);
  logStep('Restored stack running with recovered .env & MOSETTA_SQL_BOOTSTRAP=0', JSON.stringify(healthAfter.embeddedSql));

  logStep('6/6 Verify 100% data preservation, decryption, integrity, post-restore writes & clean logs');
  const hranaAfter = new HranaClient({
    sqldPort: ports.sqldPort,
    sqldAdminPort: ports.sqldAdminPort,
    authToken: restoredEnv.SQLD_AUTH_TOKEN,
    adminAuthToken: restoredEnv.SQLD_ADMIN_AUTH_TOKEN,
  });
  // Reuse the exact same pre-disaster session cookies in `client`!
  const verification = await verifyRestoredState({ client, hrana: hranaAfter, baseline, restoredEnv });
  const logsCheck = inspectCleanLogs({ projectName, envFilePath: state.envFilePath, overridePath: state.overridePath });
  assert.equal(logsCheck.ok, true, `Fatal errors detected in container logs: ${logsCheck.matches.join('; ')}`);

  console.log('VPS_DR_SUMMARY:', JSON.stringify({
    ok: true,
    durationSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
    runtimeImage,
    snapshotId: backupResult.snapshotId,
    databasesRestored: restoreResult.databasesRestored,
    objectsRestored: restoreResult.objectsRestored,
    envSha256Matched: true,
    verification,
    logsCheck,
  }, null, 2));
}

try {
  await main();
} finally {
  logStep('Teardown', 'cleaning up all DR containers, volumes, networks, and temp files');
  try {
    if (fs.existsSync(state.overridePath) && fs.existsSync(state.envFilePath)) {
      composeRun({
        projectName,
        envFilePath: state.envFilePath,
        overridePath: state.overridePath,
        args: ['--profile', 'backup', 'down', '-v', '--remove-orphans'],
        timeout: 60_000,
      });
    }
  } catch {}
  removeVolumes(state.volumes);
  stopExternalBackupS3(state.externalS3);
  if (state.backupImageBuilt) {
    try { docker(['rmi', '-f', backupImage], { timeout: 30_000 }); } catch {}
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
}
