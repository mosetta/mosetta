// Types for the naming canon (plain JS — see resolver.d.ts for why they live here).
export function normalizeSpecifier(specifier: string): string;
export function normalizeVersion(version: string): string;
export function dependencyFullId(specifier: string, version: string): string;
export function parseDependencyFullId(id: string): { normSpecifier: string; normVersion: string } | null;
export function isDependencyFullId(id: string): boolean;
