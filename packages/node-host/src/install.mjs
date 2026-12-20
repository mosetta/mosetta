#!/usr/bin/env node
import { installExecutor } from './native.mjs';

const [directory, workerd, guard] = process.argv.slice(2);
await installExecutor(directory, workerd, guard);
