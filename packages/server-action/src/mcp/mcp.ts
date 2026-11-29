/**
 * @doc A site's MCP
 *
 * The Model Context Protocol spoken by an ordinary handler of a site's address
 * (`@mosetta/server-action/mcp`): `serveMcp(request, server)` answers the protocol — JSON-RPC in,
 * JSON out, every call standing alone, no stream and no session — for a server that lists its
 * tools and calls them. `siteActionTools(request, options)` is such a server whose tools are the
 * site's actions that offer themselves as tools; each is called with an ordinary request carrying
 * the caller's own key, so the action's `authorize` decides as for any call.
 * `actionMcpTools(url, options)` serves the tools ONE action lists and calls — a palette's own
 * tools for the site's assistants (the part `tools` it plays) — and `joinedMcpServers(name,
 * servers)` serves several as one: the first to name a tool serves it. A handler that wants other
 * tools gives `serveMcp` a server of its own.
 */

/**
 * @topic Tool names
 *
 * A site's action is a tool whose id is `<palette>/<tile>.<action>` — stable through the
 * palette's releases — and whose name, as a client sees it, is that id in letters, digits, `_`
 * and `-`, or the name its `tool` says; so two palettes may each have a `send`. A tool a palette
 * serves by its `tools` action goes by `<palette>/<name>`. A client asking for a protocol revision not spoken here gets the newest; a
 * request without the caller's key is told to sign in first, with where the resource's metadata
 * is.
 */

export {
  MCP_PROTOCOL_VERSIONS,
  textResult,
  McpRpcDispatcher,
  serveMcp,
  resourceMetadataOf,
  signInFirst,
} from './mcpProtocol';
export type { IMcpTool, TMcpContent, IMcpToolResult, IMcpServer } from './mcpProtocol';

export {
  moduleParts,
  paletteToolIdOf,
  toolIdOf,
  toolsOfOffers,
  resultOfAction,
  SiteActionToolsServer,
  siteActionTools,
  ActionMcpToolsServer,
  actionMcpTools,
  JoinedMcpServer,
  joinedMcpServers,
} from './mcpToolServers';
export type { IOfferingModule, ISiteTool, ISiteToolsOptions, IActionToolsOptions } from './mcpToolServers';
