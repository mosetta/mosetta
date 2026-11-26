#!/usr/bin/env node
import { runCreateMosetta } from '../src/createMosetta.mjs';

const code = await runCreateMosetta(process.argv.slice(2));
process.exitCode = code;
