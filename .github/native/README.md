# Native npm releases

The public entry points are @mosetta/isolate and @mosetta/sql. Each has three
exact optional dependencies for Linux x64 and arm64 with glibc and for Darwin
arm64. A user installs the wrapper with npm on the target machine. There is no
install hook, executable download at startup or runtime package manager.

## Publishing a new build

1. Run the existing **Build and verify workerd for VPS** and **Build and verify
   embedded sqld** workflows on a reviewed source revision. Manual runs include
   Apple silicon. Check the upstream revisions, patch series and notices.
   Refresh workerd/ and mpl.json when the dependency inventory changes.
2. Update inputs.json. Pin the ID and SHA-256 of each verified GitHub Actions
   archive from this repository. The native tree is the Git tree from
   `git rev-parse HEAD:packages/<package>/native`. The ID addresses the zip,
   not its contents. Use fresh archives before their retention period ends.
   Use a new version for each changed set of native binaries. Never overwrite
   an existing release. All six packages must trust mosetta/mosetta and the
   workflow file publish-npm.yml for direct publication.
3. Dispatch **Publish npm packages** with channel **native** on the reviewed
   revision. On each target the job checks the zip and binary hashes, prepares
   the local npm archives and tests both APIs offline. Linux uses a dynamically
   linked helper. On macOS strip debug symbols from workerd and re-sign it.
   The publish job starts only after all three runs pass. It uses OIDC and
   checks registry integrity. When retrying a partial release use the identical
   archived bytes. Rerun the failed job so the verified inputs are reused.
4. Download the three native-* artifacts of this successful workflow into an
   empty directory, preserving the artifact names as subdirectories. Run
   `node .github/native/pin.mjs <directory>` from the checkout to record the
   exact versions and executable hashes in both wrappers. Review the diff
   against the job logs. Update the wrapper versions and pnpm-lock.yaml, then
   run the workspace and native checks. Only the wrappers' two manifests
   should change versions in this release commit.
5. After merging, use publish-npm.yml on main with channel **latest** and the
   full release commit SHA. Once the registry serves the new releases, run
   channel **verify-native**. It installs latest in an empty project on three
   supported targets and checks the unsupported-platform message on Windows.
   No publish credentials are needed in consumer tests.

For changes confined to the JavaScript wrappers, keep existing binary pins
and use the normal wrapper release process. The pins are for the exact bytes
distributed on npm. Separate builds from the same sources can differ.
