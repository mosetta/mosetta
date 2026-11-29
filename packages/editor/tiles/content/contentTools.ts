// Aggregates all MCP content tool actions exposed on a site's content server module.
import { CONTENT_MEDIA_TOOLS } from './contentToolsMedia';
import { CONTENT_READ_TOOLS } from './contentToolsRead';
import { CONTENT_RESOURCE_TOOLS } from './contentToolsResources';
import { CONTENT_WRITE_TOOLS } from './contentToolsWrite';

/** All content tools offered on a site's MCP address. */
export const CONTENT_TOOLS = [
  ...CONTENT_READ_TOOLS,
  ...CONTENT_WRITE_TOOLS,
  ...CONTENT_RESOURCE_TOOLS,
  ...CONTENT_MEDIA_TOOLS,
];
