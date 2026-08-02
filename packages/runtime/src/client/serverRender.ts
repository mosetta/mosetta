// Effective-ssr — the pure half of the client gate (SSR epic stage 4; the react scope/gate live
// in @distrojs/react). A node is server-rendered iff the branch is enabled AND neither the node
// nor an ancestor opted out (ssr:false), is lazy, or is pinned to a foreign provider. The SAME
// rule the server's closure walk applies (server router/closure.ts).
export interface ISsrFlags {
  ssr?: unknown;
  lazy?: unknown;
  provider?: unknown;
}

export function isNodeServerRendered(node: ISsrFlags, inherited: boolean): boolean {
  return inherited && node.ssr !== false && node.lazy !== true && typeof node.provider !== 'string';
}
