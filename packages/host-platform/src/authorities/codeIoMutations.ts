import { verifyReleaseStores } from '@mosetta/build/release-store-contract';
import { IdentityError } from '@mosetta/identity';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectIoOperation, SqlProjectIo } from '@mosetta/tenancy';
import { mutableCodeIo } from './codeIo';
import type { TCodeIoOperation } from './codeIo';

const REQUIRES_CONDITIONAL_STORES = new Set<TCodeIoOperation>(['sources.write', 'release.settle', 'draft.add']);

interface IConditionalCodeContext {
  readonly operation: IProjectIoOperation;
  readonly executor: SqlProjectIo;
  readonly send: typeof fetch;
}

async function assertConditionalStores(
  pair: Readonly<Record<'public' | 'private', IStoreConnector>>,
  { operation, executor, send }: IConditionalCodeContext,
): Promise<void> {
  const guardedFetch: typeof fetch = async (input, init) => {
    const lease = await executor.confirm(operation);
    lease.checkpoint();
    return send(input, { ...init, redirect: 'manual' });
  };
  const store = (provider: IStoreConnector) => new StoreCapabilityCore({ provider, mode: 'read-write' }, guardedFetch);
  try {
    await verifyReleaseStores({ public: store(pair.public), private: store(pair.private) });
  } catch (error) {
    if (error instanceof IdentityError) throw error;
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
}

/** Reuse the release store contract before opening source and draft mutation capabilities. */
export async function openCodeMutation(
  code: TCodeIoOperation,
  pair: Readonly<Record<'public' | 'private', IStoreConnector>>,
  context: IConditionalCodeContext,
): Promise<void> {
  if (!mutableCodeIo(code)) return;
  if (REQUIRES_CONDITIONAL_STORES.has(code)) await assertConditionalStores(pair, context);
  await context.executor.open(context.operation);
}
