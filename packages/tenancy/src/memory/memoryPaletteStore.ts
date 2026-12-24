import { paletteIdOf } from '../model';
import type { IPaletteRecord, IProjectRecord } from '../model';
import type { TEnsurePaletteResult } from '../registry';
import { PaletteClaimPolicy } from '../palettePolicy';

export interface IMemoryPaletteStorePorts {
  readonly now: () => string;
  readonly newId: () => string;
  readonly projects: ReadonlyMap<string, IProjectRecord>;
}

/** In-memory tile palette ownership, attachments, and served-palette bindings. */
export class MemoryPaletteStore {
  private readonly palettes = new Map<string, IPaletteRecord>();

  /** projectId -> brand -> publisher */
  private readonly served = new Map<string, Map<string, string>>();

  /** projectId -> attached brands in order */
  private readonly attachments = new Map<string, string[]>();

  constructor(private readonly ports: IMemoryPaletteStorePorts) {}

  withPalettes(project: IProjectRecord): IProjectRecord {
    const palettes = [...(this.attachments.get(project.id) ?? [])];
    const served = this.served.get(project.id) ?? new Map<string, string>();
    const paletteOwners: Record<string, string> = {};
    for (const brand of palettes) {
      const ownerId = this.palettes.get(brand)?.projectId;
      const ownerSubdomain = ownerId ? this.ports.projects.get(ownerId)?.subdomain : undefined;
      if (ownerSubdomain) paletteOwners[brand] = ownerSubdomain;
    }
    return {
      ...project,
      palettes,
      servedPalettes: palettes.filter((brand) => served.has(brand)),
      ...(Object.keys(paletteOwners).length > 0 ? { paletteOwners } : {}),
    };
  }

  removeProject(projectId: string): void {
    this.attachments.delete(projectId);
    this.served.delete(projectId);
    for (const palette of [...this.palettes.values()].filter((p) => p.projectId === projectId)) {
      this.palettes.delete(palette.brand);
      for (const [project, brands] of this.attachments) {
        this.attachments.set(project, brands.filter((b) => b !== palette.brand));
      }
      for (const servedMap of this.served.values()) {
        servedMap.delete(palette.brand);
      }
    }
  }

  palette(brand: string): IPaletteRecord | null {
    return this.palettes.get(brand) ?? null;
  }

  paletteById(id: string): IPaletteRecord | null {
    return [...this.palettes.values()].find((p) => p.id === id) ?? null;
  }

  private attach(projectId: string, brand: string): void {
    const attached = this.attachments.get(projectId) ?? [];
    if (!attached.includes(brand)) this.attachments.set(projectId, [...attached, brand]);
  }

  private validateNewClaim(
    ...args: [project: IProjectRecord, brand: string, paletteId: string | undefined, options?: { readonly allowPlatformReserved?: boolean }]
  ): TEnsurePaletteResult | null {
    const [project, brand, paletteId, options] = args;
    const brandFailure = PaletteClaimPolicy.validateNewBrand(brand, project.namespace, options);
    if (brandFailure) return brandFailure;
    if (brand !== project.namespace) {
      const ownerOfNs = [...this.ports.projects.values()].find((p) => p.namespace === brand && p.id !== project.id);
      const nsFailure = PaletteClaimPolicy.checkNamespaceOwner(ownerOfNs?.id ?? null, project.id, brand);
      if (nsFailure) return nsFailure;
    }
    if (!paletteId) return null;
    const byId = this.paletteById(paletteId);
    return PaletteClaimPolicy.checkPaletteIdConflict(byId?.brand ?? null, brand, paletteId);
  }

  ensurePalette(
    ...args: [projectId: string, brand: string, paletteId?: string, options?: { readonly allowPlatformReserved?: boolean }]
  ): TEnsurePaletteResult {
    const [projectId, brand, paletteId, options] = args;
    const idFailure = PaletteClaimPolicy.validatePaletteId(paletteId);
    if (idFailure) return idFailure;
    const project = this.ports.projects.get(projectId);
    if (!project) return { ok: false, code: 'PROJECT_NOT_FOUND', message: `project "${projectId}" not found` };
    const known = this.palettes.get(brand);
    if (known) {
      const conflict = PaletteClaimPolicy.checkExistingBrand(known, projectId, brand);
      if (conflict) return conflict;
      this.attach(projectId, known.brand);
      return { ok: true, palette: known, synced: Boolean(paletteId && known.id !== paletteId) };
    }
    const precheck = this.validateNewClaim(project, brand, paletteId, options);
    if (precheck) return precheck;
    const palette: IPaletteRecord = { id: paletteId ?? paletteIdOf(this.ports.newId()), brand, projectId, createdAt: this.ports.now() };
    this.palettes.set(palette.brand, palette);
    this.attach(projectId, palette.brand);
    return { ok: true, palette, synced: false };
  }

  attachPalette(projectId: string, brand: string, ownerSubdomain: string): boolean {
    const palette = this.palettes.get(brand);
    if (!this.ports.projects.has(projectId) || !palette || palette.projectId === projectId) return false;
    const owner = this.ports.projects.get(palette.projectId);
    if (!owner || owner.subdomain !== ownerSubdomain || owner.status !== 'active') return false;
    const attached = this.attachments.get(projectId) ?? [];
    if (attached.includes(brand)) return false;
    this.attachments.set(projectId, [...attached, brand]);
    return true;
  }

  attachServed(projectId: string, brand: string, servedBy: string): boolean {
    const palette = this.palettes.get(brand);
    if (!this.ports.projects.has(projectId) || !palette || palette.projectId === projectId) return false;
    this.attach(projectId, brand);
    const served = this.served.get(projectId) ?? new Map<string, string>();
    served.set(brand, servedBy);
    this.served.set(projectId, served);
    return true;
  }

  detachServed(projectId: string, brand: string): void {
    if (this.served.get(projectId)?.delete(brand)) {
      this.attachments.set(projectId, (this.attachments.get(projectId) ?? []).filter((b) => b !== brand));
    }
  }
}
