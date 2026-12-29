import type { IHostStoreGrant } from '@mosetta/server/storeGrant';
import { RuntimeHostError } from '../../errors/runtimeHostError';
import type { INativeHostExportsOptions } from './nativeHostContext';
import { getCapDescriptor } from './nativeLoader';
import type { ICapDescriptor } from './nativeLoader';

type TReader = 'ResourceReadInvocation' | 'PreviewRead';

interface IWireGrant extends Omit<IHostStoreGrant, 'managedRead' | 'previewRead'> {
  readonly managedRead?: ICapDescriptor;
  readonly previewRead?: { readonly reader: ICapDescriptor; readonly isolationKey: string };
}

function invalidReader(): never {
  throw new RuntimeHostError('CAPABILITY_FORBIDDEN', 'Invalid store reader');
}

function checked(reader: ICapDescriptor | null, service: TReader, target: string): ICapDescriptor {
  if (reader?.__mosettaCap !== 'fetcher' || reader.service !== service || reader.target !== target
    || !reader.props || typeof reader.props !== 'object' || Array.isArray(reader.props)) invalidReader();
  return reader;
}

/** Only forward host-issued readers used by this view. Never copy a pass into a public grant. */
export function encodeStoreGrant(input: IHostStoreGrant, target: string): IWireGrant {
  const { managedRead, previewRead, ...grant } = input;
  if (grant.provider.store !== 'content' || grant.published || grant.view === 'public') return grant;
  return {
    ...grant,
    ...(managedRead && grant.view === 'action'
      ? { managedRead: checked(getCapDescriptor(managedRead), 'ResourceReadInvocation', target) } : {}),
    ...(previewRead && grant.previewKey ? {
      previewRead: {
        reader: checked(getCapDescriptor(previewRead.reader), 'PreviewRead', target),
        isolationKey: previewRead.isolationKey,
      },
    } : {}),
  };
}

function bind<T>(
  cap: ICapDescriptor, handler?: (req: Request, props: T) => Promise<Response>,
): { fetch(req: Request): Promise<Response> } {
  if (!handler) invalidReader();
  const props = cap.props as T;
  return { fetch: (req: Request) => handler(req, props) };
}

/** Rust matches the entire wire grant against the current invocation before dispatch. */
export function decodeStoreGrant(input: IWireGrant, options: INativeHostExportsOptions): IHostStoreGrant {
  const { managedRead, previewRead, ...grant } = input;
  const target = options.targetWorker ?? 'sys:platform';
  if ((managedRead || previewRead) && (grant.provider.store !== 'content' || grant.published || grant.view === 'public')) invalidReader();
  if ((managedRead && grant.view !== 'action') || (previewRead && !grant.previewKey)) invalidReader();
  return {
    ...grant,
    ...(managedRead ? { managedRead: bind(checked(managedRead, 'ResourceReadInvocation', target), options.resourceReadInvocation) } : {}),
    ...(previewRead ? {
      previewRead: {
        reader: bind(checked(previewRead.reader, 'PreviewRead', target), options.previewRead),
        isolationKey: previewRead.isolationKey,
      },
    } : {}),
  };
}
