const CODE_POINTER = /^projects\/[a-z0-9][a-z0-9-]*\/(?:index\.json|deps\/index\.json|drafts\/pool\.json)$/;
const PRIVATE_CODE_POINTER = /^projects\/[a-z0-9][a-z0-9-]*\/(?:drafts\/(?:@[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9._-]*\/revisions\.json|sources\/(?:(?:@[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9._-]*\/)?head\.json)$/;
const CONTENT_POINTER = /^projects\/[^/]+\/manifest\.json$/;

export function isCodePointer(key) {
  return CODE_POINTER.test(key);
}

export function isReleaseBinding(key) {
  return /^projects\/[a-z0-9][a-z0-9-]*\/releases\/bindings\/.+/.test(key);
}

export function isPrivateCodePointer(key) {
  return isCodePointer(key) || PRIVATE_CODE_POINTER.test(key);
}

export function isContentPointer(key) {
  return CONTENT_POINTER.test(key);
}
