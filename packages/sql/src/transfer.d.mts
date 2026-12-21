import type { SqlServerOptions } from './sql.mjs';

export type TransferOptions = Pick<SqlServerOptions, 'path' | 'binary' | 'sha256'>;

/** Reserve a new destination directory. Returns its one-time transfer ID. */
export function prepareTransfer(options: TransferOptions): Promise<string>;
/** Seal the closed primary for this ID. Returns the trusted digest for the exported copy. */
export function exportTransfer(options: TransferOptions & { output: string; id: string }): Promise<string>;
/** Verify and activate a copy in its reserved directory. The old owner remains sealed. */
export function activateTransfer(options: TransferOptions & { input: string; digest: string }): Promise<void>;
