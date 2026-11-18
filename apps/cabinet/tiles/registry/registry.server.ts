import { defineServerSide } from '@mosetta/server-action/server';

// Registry schema and sealed imports are private operator operations, never application actions.
export default defineServerSide({ services: [] });
