import { pathToFileURL } from 'node:url';
import { PreparationError, prepareStageData } from '../../packages/vps/scripts/stagePreparation.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  prepareStageData(process.argv[2], process.env).then(() => console.log('[stage-data] Garage reader and registry ready')).catch((error) => {
    // safe: operator logs must never include credentials, response bodies, or SQL parameters.
    console.error('[stage-data] ' + (error instanceof PreparationError ? error.message : 'Registry or Garage preparation failed'));
    process.exitCode = 1;
  });
}
