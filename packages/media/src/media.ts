// Architectural invariants for @mosetta/media:
// - Strictly 3-stage managed media pipeline — NEVER allow direct public uploads to CDN:
//   1. `issue`: mint upload ticket targeting private staging prefix only.
//   2. `complete`: inspect staged bytes to verify actual magic bytes + SHA-256 digest before promotion.
//   3. `publish`: promote verified asset to public CDN strictly under `content.publish` authority.
// - No lock tables (concurrency uses atomic SQL CAS) and zero Durable Object / `cloudflare:*` deps.
// - Split S3 endpoints: server-to-S3 traffic uses internal `http://` endpoint while browser presigned
//   URLs are signed against the public `https://` presign origin.
export * from './errors';
export * from './host';
export * from './storageModel';
export * from './mediaPublication';
export * from './mediaPreviewGrants';
export * from './mediaValidation';
export * from './mediaSignature';
export * from './mediaMaintenance';
export * from './mediaResourceGate';
export * from './mediaUploadWorkflow';
export * from './mediaAccessWorkflow';
export * from './mediaListWorkflow';
export * from './mediaResources';
export * from './mediaController';
export * from './mediaRuntime';
export * from './streamDigests';
export * from './mediaBindings';
export * from './mediaUploadHeaders';
export * from './mediaAuthority';
export * from './mediaSearch';
export * from './mediaRefScanner';
export * from './mediaThumbStore';
