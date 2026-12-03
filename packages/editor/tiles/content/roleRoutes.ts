// WHERE A PALETTE PLAYS ITS PARTS (@mosetta/content/workbench): the action of a part, at this site's
// own address — the site's server answers for a palette held as code, the host sends the call on to
// the publisher for one taken as a service. Words alone: the workbench (its hooks are in
// workbench/paletteRoles.ts) and the site's connector for assistants (mcp/mcp.server.ts) both ask here.
import { isValidPackageName } from '@mosetta/runtime/naming';
import { fullServerTileId, serverActionRoute } from '@mosetta/server-action/core';
import type { TWorkbenchRole, TWorkbenchRoles } from '@mosetta/content/workbench';

/** a palette the site is connected to, with the parts it plays */
export interface IRolePalette {
  readonly brand: string;
  readonly version: string;
  /** the parts and the actions that play them — each `<tile>.<action>` */
  readonly workbench?: TWorkbenchRoles;
}

/** a palette whose server runs at another site (a service the site takes), as the host lists it for the site's editors */
export interface ITakenService extends IRolePalette {
  readonly publisher: string;
}

const ACTION_RE = /^([a-z][A-Za-z0-9-]*(?:\/[a-z][A-Za-z0-9-]*)*)\.([A-Za-z][A-Za-z0-9_]{0,63})$/;

/** this site's own address of the action that plays a part for a palette — null: it plays no such part */
export function roleRoute(palette: IRolePalette, role: TWorkbenchRole): string | null {
  const named = ACTION_RE.exec(palette.workbench?.[role] ?? '');
  if (!named || !isValidPackageName(palette.brand) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(palette.version)) return null;
  return serverActionRoute(fullServerTileId({ namespace: palette.brand, name: named[1], version: palette.version }), named[2]);
}

/** where a part is played: the first of the palettes that plays it — null: none does */
export function roleRouteOf(palettes: readonly IRolePalette[], role: TWorkbenchRole): string | null {
  for (const palette of palettes) {
    const route = roleRoute(palette, role);
    if (route) return route;
  }
  return null;
}

/** every palette that plays a part, with where it plays it — a brand once, the first to name it */
export function roleRoutesOf(palettes: readonly IRolePalette[], role: TWorkbenchRole): { brand: string; route: string }[] {
  const found: { brand: string; route: string }[] = [];
  for (const palette of palettes) {
    const route = roleRoute(palette, role);
    if (route && !found.some((p) => p.brand === palette.brand)) found.push({ brand: palette.brand, route });
  }
  return found;
}

/**
 * The palettes the site holds as code that play a part: what its catalog says (the newest version
 * of each), less the ones it switched off and the ones whose server runs elsewhere — those play
 * their parts as services.
 */
export function heldRolePalettes(
  catalog: readonly { palette: string; version: string; workbench: IRolePalette['workbench'] }[],
  disabled: readonly string[],
  taken: readonly ITakenService[],
): IRolePalette[] {
  return catalog
    .filter((p) => !disabled.includes(p.palette) && !taken.some((t) => t.brand === p.palette))
    .map((p) => ({ brand: p.palette, version: p.version, workbench: p.workbench }));
}
