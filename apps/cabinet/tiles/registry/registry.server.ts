import { defineServerSide } from '@mosetta/server-action/server';

/** @action-surface none — Operator-only registry schema; no public server actions */
// Registry schema and sealed imports are private operator operations, never application actions.
export default defineServerSide({ services: [] });
