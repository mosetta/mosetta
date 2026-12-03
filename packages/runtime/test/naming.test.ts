import { describe, expect, it } from 'vitest';
import * as coreNaming from '@mosetta/core/naming';
import * as runtimeNaming from '../src/naming.js';

describe('@mosetta/runtime/naming', () => {
  it('re-exports canonical zero-dep naming primitives from @mosetta/core/naming', () => {
    expect(runtimeNaming.formatTileId).toBe(coreNaming.formatTileId);
    expect(runtimeNaming.parseTileId).toBe(coreNaming.parseTileId);
    expect(runtimeNaming.formatDepId).toBe(coreNaming.formatDepId);
    expect(runtimeNaming.parseDepId).toBe(coreNaming.parseDepId);
    expect(runtimeNaming.isDepId).toBe(coreNaming.isDepId);
    expect(runtimeNaming.depCdnPath).toBe(coreNaming.depCdnPath);
    expect(runtimeNaming.parseDepArtifactPath).toBe(coreNaming.parseDepArtifactPath);
    expect(runtimeNaming.canonicalDepSpecifier).toBe(coreNaming.canonicalDepSpecifier);
    expect(runtimeNaming.depAliasesOf).toBe(coreNaming.depAliasesOf);
    expect(runtimeNaming.parseBlueprintRef).toBe(coreNaming.parseBlueprintRef);
    expect(runtimeNaming.formatBlueprintRef).toBe(coreNaming.formatBlueprintRef);
    expect(runtimeNaming.formatDistributionId).toBe(coreNaming.formatDistributionId);
    expect(runtimeNaming.cssScopeClass).toBe(coreNaming.cssScopeClass);
    expect(runtimeNaming.cssScopeClass({ pkg: '@acme/ui', version: '1.0.0', tile: 'forms/button' }))
      .toBe(coreNaming.cssScopeClass('@acme/ui@1.0.0/forms/button/component'));
    expect(runtimeNaming.isModuleUrl).toBe(coreNaming.isModuleUrl);

    // Clean break: legacy mangled dependency helpers must not exist
    expect('dependencyFullId' in runtimeNaming).toBe(false);
    expect('normalizeSpecifier' in runtimeNaming).toBe(false);
    expect('normalizeVersion' in runtimeNaming).toBe(false);
    expect('parseDependencyFullId' in runtimeNaming).toBe(false);
    expect('isDependencyFullId' in runtimeNaming).toBe(false);
  });
});
