#!/usr/bin/env node
import { TelemetryNodeIngestServer } from '../src/ingestNode.ts';

const instance = await TelemetryNodeIngestServer.bootFromEnv(process.env);
console.info(`[mosetta telemetry-ingest] listening on :${instance.port}`);
