import { stagePool } from '../lib/stagePool.mjs';

const pool = stagePool(process.env.E2E_TARGET, process.env.E2E_SIGN_IN_SECRET);
console.log(JSON.stringify(await pool.rotate()));
