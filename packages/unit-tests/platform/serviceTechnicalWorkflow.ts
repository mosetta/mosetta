import type { IInstallations } from '../../services/src/protocolEntry';
import type { IServiceTechnicalPort } from '../../services/src/services';
/** Workflow-only port. The separate serviceTechnicalIo suite executes real primary/INTERNAL SQL. */
export function serviceTechnicalWorkflow(installations: IInstallations | null): IServiceTechnicalPort {
  const used = new Set<string>();
  return { outgoing: ()=>Promise.resolve({ finish: ()=>Promise.resolve(), uncertain: ()=>Promise.resolve() }),
    incoming: (input)=>{
      if (!installations || used.has(input.proof)) return Promise.reject(new Error('A workflow proof cannot be replayed'));
      used.add(input.proof); return Promise.resolve({ create: (value)=>installations.create(value), refuse: ()=>Promise.resolve(), uncertain: ()=>Promise.resolve() });
    }, remove: (value)=>installations ? installations.setStatus(value.id, 'removed') : Promise.reject(new Error('No publisher')) };
}
