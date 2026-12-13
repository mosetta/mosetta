// The editor's content persistence server module: wires read/catalog actions, mutation actions,
// and assistant MCP tools behind the opt-in content transport and typed host mutation door.
import { ContentRepository, DevContentTransport } from '@mosetta/content';
import { defineServerSide } from '@mosetta/server-action/server';
import { CatalogService, EditorContentMutations, EditorContentReuse } from './contentBase';
import { CONTENT_MUTATION_ACTIONS } from './contentMutationActions';
import { CONTENT_READ_ACTIONS } from './contentReadActions';
import { CONTENT_TOOLS } from './contentTools';
import { CONTENT_UPGRADE_ACTIONS } from './contentUpgradeActions';
import { AddProjectDomainAction, ListProjectDomainsAction, RemoveProjectDomainAction, VerifyProjectDomainAction } from '../domains/domainsActions';

// Protected resource writes use the event-bound typed host port. Managed transport is read-only.
export default defineServerSide({
  services: [
    DevContentTransport,
    EditorContentMutations,
    EditorContentReuse,
    ContentRepository,
    CatalogService,
    ListProjectDomainsAction,
    AddProjectDomainAction,
    VerifyProjectDomainAction,
    RemoveProjectDomainAction,
    ...CONTENT_READ_ACTIONS,
    ...CONTENT_MUTATION_ACTIONS,
    ...CONTENT_UPGRADE_ACTIONS,
    // the same work as an assistant's tools — what a site's MCP address offers (contentTools.ts)
    ...CONTENT_TOOLS,
  ],
});
