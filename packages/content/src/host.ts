// A HOST DESCRIBES ITSELF. Every installation answers its pages/content/translator routes. A
// configured native media plane is declared explicitly; each host keeps what it can — the project's
// secrets, the services it takes, the person's own repositories to link. (The project's notes, its
// journal, what it links and the conversations are the editor's own code since ADR-0088; an
// assistant, its tools and dictation are a palette's the site takes — neither is the host's.) At `/__mosetta__/project` it says which, by
// name, with the path where each answers. The editor offers what is declared, where it is declared,
// and guesses no path: a host that declares nothing (a dev server has no description) is offered
// none of them, and a host of its own may keep them anywhere it likes.

/** where a host describes the project it serves, and itself */
export const PROJECT_INFO_PATH = '/__mosetta__/project';

/** what a host may keep for the editor beyond the protocol's routes */
export const HOST_CAPABILITIES = [
  /** private staged upload, verified save and separate publication */
  'media',
  /** the person's own repositories the platform's GitHub app reads — one to link to the project */
  'repositories',
  /** the tile palettes the site takes, switched by its owner */
  'palettes',
  /** the project's secrets, managed by its owner */
  'secrets',
  /** the services the site takes from other sites — listed for its editors, connected and ended by its owner */
  'services',
  /** the site's people and roles — seen by its people, changed by whoever manages them */
  'members',
  /** one-time project role invitations */
  'invitations',
  /** the project's logical resource scopes and their management */
  'scopes',
  /** project telemetry queries, pipeline transition graph, and live tail */
  'telemetry',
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
