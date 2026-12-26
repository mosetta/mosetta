import type { IExternalTileHostsStore } from './externalTileHosts';
import type { IProjectMcpOverridesStore } from './mcpOverrides';
import type { IPaletteCapabilityStore } from './paletteCapabilities';
import type { IPaletteExtensionStore } from './paletteExtensions';
import type { IProjectDomainsStore } from './projectDomains';
import type { IProjectRegistry } from './registry';

/** Builds cache-invalidating pass-through wrappers for the project registry's sub-stores. */
export function buildCachedSubStores(
  inner: IProjectRegistry,
  clearProjects: () => void,
): {
  readonly externalTileHosts: IExternalTileHostsStore;
  readonly paletteCapabilities: IPaletteCapabilityStore;
  readonly paletteExtensions: IPaletteExtensionStore;
  readonly mcpOverrides: IProjectMcpOverridesStore;
  readonly domains: IProjectDomainsStore;
} {
  return {
    externalTileHosts: {
      list: (projectId) => inner.externalTileHosts.list(projectId),
      add: async (projectId, input) => {
        const res = await inner.externalTileHosts.add(projectId, input);
        if (res.ok) clearProjects();
        return res;
      },
      update: async (projectId, id, patch) => {
        const res = await inner.externalTileHosts.update(projectId, id, patch);
        if (res) clearProjects();
        return res;
      },
      remove: async (projectId, id) => {
        const res = await inner.externalTileHosts.remove(projectId, id);
        if (res) clearProjects();
        return res;
      },
    },
    paletteCapabilities: {
      list: (projectId) => inner.paletteCapabilities.list(projectId),
      put: async (projectId, selection, revision) => {
        const saved = await inner.paletteCapabilities.put(projectId, selection, revision);
        if (saved) clearProjects();
        return saved;
      },
    },
    paletteExtensions: {
      list: (projectId) => inner.paletteExtensions.list(projectId),
      set: async (projectId, input) => {
        const saved = await inner.paletteExtensions.set(projectId, input);
        if (saved) clearProjects();
        return saved;
      },
    },
    mcpOverrides: {
      list: (projectId) => inner.mcpOverrides.list(projectId),
      set: async (projectId, input) => {
        const saved = await inner.mcpOverrides.set(projectId, input);
        if (saved) clearProjects();
        return saved;
      },
    },
    domains: {
      list: (projectId) => inner.domains.list(projectId),
      byId: (projectId, id) => inner.domains.byId(projectId, id),
      add: async (projectId, rawDomain) => {
        const res = await inner.domains.add(projectId, rawDomain);
        if (res.ok) clearProjects();
        return res;
      },
      markVerified: async (projectId, id) => {
        const res = await inner.domains.markVerified(projectId, id);
        if (res) clearProjects();
        return res;
      },
      remove: async (projectId, id) => {
        const res = await inner.domains.remove(projectId, id);
        if (res) clearProjects();
        return res;
      },
      findVerifiedProjectId: (domain) => inner.domains.findVerifiedProjectId(domain),
    },
  };
}
