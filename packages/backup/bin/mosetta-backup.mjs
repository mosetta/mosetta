#!/usr/bin/env node
import { Errors } from '@mosetta/core';
import { runBackupCli } from '../src/cli.ts';

try {
  const code = await runBackupCli(process.argv.slice(2), process.env);
  process.exit(code);
} catch (caught) {
  console.error(`[mosetta-backup] ${Errors.toError(caught).message}`);
  process.exit(1);
}
