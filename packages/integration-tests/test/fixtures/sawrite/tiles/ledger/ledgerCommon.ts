import { ServerActionToken } from '@mosetta/server-action/core';

export type TLedgerOp = 'tally' | 'rollback' | 'rows';

export interface ILedgerInput {
  readonly op: TLedgerOp;
  readonly name: string;
}

export interface ILedgerAnswer {
  readonly count?: number;
  readonly changes?: number;
  readonly rowsWritten?: number;
  readonly failed?: boolean;
  readonly message?: string;
  readonly n?: number;
  readonly raw?: unknown[][];
}

export const ledgerToken = new ServerActionToken<ILedgerInput, ILedgerAnswer>({
  actionName: 'ledger',
});
