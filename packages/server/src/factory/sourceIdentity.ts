import type { IArtifactRef, ILineInstruction } from '@mosetta/router/core';
import type { ILocated } from './shared';

/** Code location and integrity participate in action identity, independently of request authority. */
export async function instructionSourceIdentity(instruction: ILineInstruction, resolver: { locate(ref: IArtifactRef): ILocated | null }): Promise<string> {
  const refs = Object.entries(instruction.modules).sort(([a], [b]) => a.localeCompare(b)).map(([name, ref]) => [name,
    ref.store, ref.provider ?? null, ref.path, ref.integrity ?? null, resolver.locate(ref)?.url ?? null]);
  const inline = Object.entries(instruction.sources ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([refs, inline]))));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
