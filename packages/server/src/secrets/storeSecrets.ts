// A project's secrets in an OBJECT STORE — a host with no database (an installation of its own:
// MinIO, an S3 bucket, a folder): every entry of a project in one JSON object, the secrets' values
// sealed (./sealing.ts) as anywhere else. A change reads and writes the whole object — a project's
// secrets are a handful, set by its owner now and then, never written by its visitors.
import { SecretStoreError, SecretValidationError } from '../errors';
import type { ISecretEntry, ISecretsStore } from './projectSecrets';

/** what the store needs of the object store: the project's place in it, read and written whole */
export interface ISecretsObjects {
  get(key: string): Promise<Response>;
  put(key: string, body: string, meta: { contentType?: string }): Promise<Response>;
}

const isEntry = (value: unknown): value is ISecretEntry => {
  const e = value as Partial<ISecretEntry> | null;
  return Boolean(e) && typeof e!.scope === 'string' && typeof e!.name === 'string' && typeof e!.value === 'string' && typeof e!.secret === 'boolean';
};

export class StoreSecrets implements ISecretsStore {
  /** `prefix`: where the projects' objects lie — `secrets/` keeps `secrets/<project>.json` */
  constructor(private readonly objects: ISecretsObjects, private readonly prefix = 'secrets/') {}

  private keyOf(projectId: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) {
      throw new SecretValidationError(`${projectId} is not a project's id a store keeps secrets under`);
    }
    return `${this.prefix}${projectId}.json`;
  }

  async list(projectId: string): Promise<ISecretEntry[]> {
    const res = await this.objects.get(this.keyOf(projectId));
    if (res.status === 404) {
      await res.body?.cancel();
      return [];
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new SecretStoreError(`the secrets could not be read: ${res.status}`);
    }
    const held = await res.json().catch(() => null) as { entries?: unknown } | null;
    return Array.isArray(held?.entries) ? held.entries.filter(isEntry).map((e) => ({ ...e, keyVersion: Number(e.keyVersion) || 0, updatedBy: e.updatedBy ?? null })) : [];
  }

  private async write(projectId: string, entries: readonly ISecretEntry[]): Promise<void> {
    const res = await this.objects.put(this.keyOf(projectId), JSON.stringify({ entries }), { contentType: 'application/json; charset=utf-8' });
    await res.body?.cancel();
    if (!res.ok) throw new SecretStoreError(`the secrets could not be written: ${res.status}`);
  }

  async put(projectId: string, entry: ISecretEntry): Promise<void> {
    const held = await this.list(projectId);
    await this.write(projectId, [...held.filter((e) => e.scope !== entry.scope || e.name !== entry.name), entry]);
  }

  async remove(projectId: string, scope: string, name: string): Promise<boolean> {
    const held = await this.list(projectId);
    const left = held.filter((e) => e.scope !== scope || e.name !== name);
    if (left.length === held.length) return false;
    await this.write(projectId, left);
    return true;
  }

  async lookup(projectId: string, name: string, scopes: readonly string[]): Promise<ISecretEntry[]> {
    return (await this.list(projectId)).filter((e) => e.name === name && scopes.includes(e.scope));
  }
}
