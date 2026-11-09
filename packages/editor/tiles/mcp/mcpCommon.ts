// What an address of the assistant's connector sets — shared by its handler (`mcp.server.ts`) and its
// form (`mcp.editor.tsx`).

/** an address's settings for the connector (its root's) */
export interface IMcpSettings {
  /** the name the assistant shows the connector by — the site's address when empty */
  readonly title?: string;
  /** what the assistant is told about the site and its tools */
  readonly instructions?: string;
  /** `optional` — a caller nobody signed in for comes in too (each tool still decides) */
  readonly signIn?: 'required' | 'optional';
  /** the tools served, by id (`<palette>/<module>.<action>`, a host's `host/<name>`); none — every tool the site and its host offer */
  readonly tools?: readonly string[];
}
