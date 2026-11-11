// A HOST DESCRIBES ITSELF. Every installation answers the protocol's own routes (the pages, the
// content, a media upload, the translator); beyond them each keeps what it can — an assistant, the
// project's secrets, the person's own repositories to link. (The project's notes, its journal, what
// it links and the conversations are the editor's own code since ADR-0088, not the host's.) At `/__mosetta__/project` it says which, by
// name, with the path where each answers. The editor offers what is declared, where it is declared,
// and guesses no path: a host that declares nothing (a dev server has no description) is offered
// none of them, and a host of its own may keep them anywhere it likes.

/** where a host describes the project it serves, and itself */
export const PROJECT_INFO_PATH = '/__mosetta__/project';

/** what a host may keep for the editor beyond the protocol's routes */
export const HOST_CAPABILITIES = [
  /** the assistant that edits the site with the person */
  'assistant',
  /** the first task of a site just made to move another one in */
  'onboarding',
  /** speech written out (else the browser's own recognition) */
  'transcribe',
  /** the person's own repositories the platform's GitHub app reads — one to link to the project */
  'repositories',
  /** the project's icon, set and drawn */
  'icon',
  /** the tile palettes the site takes, switched by its owner */
  'palettes',
  /** the project's secrets, managed by its owner */
  'secrets',
  /**
   * the host's own tools for the site, spoken as MCP to its editors: previews, pictures of pages,
   * media, the site's code and notes — what a connector of the site serves beside its actions
   */
  'tools',
  /** the services the site takes from other sites — listed for its editors, connected and ended by its owner */
  'services',
] as const;

export type THostCapability = (typeof HOST_CAPABILITIES)[number];

/** what a host keeps, by name: the path where it answers */
export type THostCapabilities = Partial<Readonly<Record<THostCapability, string>>>;

const KNOWN = new Set<string>(HOST_CAPABILITIES);

// a path on the host itself: never another origin, never a protocol-relative `//elsewhere`
const PATH_RE = /^\/(?![/\\])[\w\-./~%]*$/;

/** the capabilities a description declares — unknown names, and anything but a path on the host, dropped */
export function hostCapabilitiesOf(declared: unknown): THostCapabilities {
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) return {};
  const known: Partial<Record<THostCapability, string>> = {};
  for (const [name, path] of Object.entries(declared as Record<string, unknown>)) {
    if (KNOWN.has(name) && typeof path === 'string' && PATH_RE.test(path)) known[name as THostCapability] = path;
  }
  return known;
}
