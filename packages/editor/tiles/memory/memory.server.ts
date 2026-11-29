// Project documents use the typed Root port. Personal actions retain their separate self-bound client.
import { defineServerSide } from '@mosetta/server-action/server';
import { PERSONAL_MEMORY_ACTIONS } from './personalMemoryActions';
import { PROJECT_MEMORY_ACTIONS } from './projectMemoryActions';

export default defineServerSide({
  services: [
    ...PROJECT_MEMORY_ACTIONS,
    ...PERSONAL_MEMORY_ACTIONS,
  ],
});
