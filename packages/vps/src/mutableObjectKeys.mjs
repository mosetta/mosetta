const CODE_POINTER = /^projects\/[a-z0-9][a-z0-9-]*\/(?:index\.json|deps\/index\.json)$/;
const CONTENT_POINTER = /^projects\/[^/]+\/manifest\.json$/;

export function isCodePointer(key) {
  return CODE_POINTER.test(key);
}

export function isContentPointer(key) {
  return CONTENT_POINTER.test(key);
}
