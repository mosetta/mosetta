export const RELEASE_STORE_CONTRACT_KEY: 'releases/bindings/contract/v1.json';
export const RELEASE_STORE_CONTRACT_HEADER: 'x-mosetta-release-contract';
export const RELEASE_STORE_CONTRACT_VERSION: 'atomic-v1';
export function declareAtomicReleaseStore(response: Response): Response;
export function attestReleaseStoreRead(response: Response, target: string): Response;
