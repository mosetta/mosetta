import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { StoreCapabilityCore } from '@mosetta/stores';

export const catalogueReceiptKey = (id: string, digest: string): string => `releases/catalogues/${id}/${digest}.json`;

export async function persistReceipt(target: StoreCapabilityCore, receipt: { id: string; digest: string; text: string }): Promise<void> {
  const { id, digest, text } = receipt, key = catalogueReceiptKey(id, digest);
  const saved = await target.put(key, text, {
    contentType: 'application/json', ifNoneMatch: '*',
  });
  if (!saved.ok && saved.status !== 412) throw new IdentityError('IDENTITY_UNAVAILABLE');
  if (saved.status === 412) {
    const existing = await target.get(key);
    if (!existing.ok || await ProjectCataloguePolicy.hash(await existing.text()) !== digest) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
}
