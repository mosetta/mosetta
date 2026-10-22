// The node side of the scanner — ONLY framework resolutions: the files the build mixes in by
// itself (systemjs, the runtime's bootstrap), resolved from the installation of @mosetta/build —
// the build's node host (@mosetta/build/node), which the platform's build container uses too.
//
// The package-catalog scanner itself is portable and lives in `@mosetta/build/scanner`.
export { frameworkFileOf, frameworkResolutions } from '@mosetta/build/node';
