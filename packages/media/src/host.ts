/** Tenancy-free host-side media bridge and path constants (safe to bundle in standalone hosts). */
export { MEDIA_BRIDGE_PATH } from './mediaPaths';
export {
  HOST_MEDIA_AVAILABILITY_PATH,
  HostMediaBridge,
  hostMediaAvailable,
  hostMediaPath,
  hostMediaThrough,
} from './hostMedia';
export type {
  IHostMediaBridgeOptions,
  IHostMediaIdentity,
  IMediaAuthorityBinding,
  IMediaAuthorityFactory,
  THostMediaThroughArgs,
} from './hostMedia';
