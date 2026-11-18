import { IdentityError } from '../errors/identityError';
import { ProjectAllowances, OPERATION_RE } from './policy';
import type { IOperationDefinition } from './policy';

export interface IProjectCatalogueWitness {
  readonly sourceKey: string;
  readonly sourceGeneration: number;
  readonly revision: number;
  readonly hash: string;
}

export class ProjectCataloguePolicy {
  static witness(value: IProjectCatalogueWitness | undefined): IProjectCatalogueWitness {
    if (!value || !/^[a-f0-9]{64}$/.test(value.sourceKey) || !/^[a-f0-9]{64}$/.test(value.hash)
      || !Number.isSafeInteger(value.sourceGeneration) || value.sourceGeneration < 1
      || !Number.isSafeInteger(value.revision) || value.revision < 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { sourceKey: value.sourceKey, sourceGeneration: value.sourceGeneration, revision: value.revision, hash: value.hash };
  }

  static operations(input: readonly IOperationDefinition[]): IOperationDefinition[] {
    if (!Array.isArray(input) || input.length > 4096 || input.some((one: IOperationDefinition) => !one
      || typeof one.name !== 'string' || !OPERATION_RE.test(one.name) || one.target !== 'resource' && one.target !== 'project')
      || new Set(input.map((one: IOperationDefinition) => one.name)).size !== input.length) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return input.map((one: IOperationDefinition) => ({ name: one.name, target: one.target })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  }

  static async digest(sourceKey: string, operations: readonly IOperationDefinition[]): Promise<string> {
    if (!ProjectAllowances.isId(sourceKey)) throw new IdentityError('INVALID_CONFIG');
    return this.hash(JSON.stringify({ sourceKey, operations: this.operations(operations) }));
  }

  static async hash(value: string): Promise<string> {
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))].map((one) => one.toString(16).padStart(2, '0')).join('');
  }
}
