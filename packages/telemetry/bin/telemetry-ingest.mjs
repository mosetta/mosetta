#!/usr/bin/env node
import { bootIngestFromEnv } from '../src/ingestNode.ts';

const instance = await bootIngestFromEnv(process.env);
console.info(`[mosetta telemetry-ingest] listening on :${instance.port}`);
