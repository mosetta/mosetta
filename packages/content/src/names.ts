// A NAME for a draft: two friendly words, drawn from the draft's id — `brave-otter`. A draft
// used to be known by the first eight characters of its id, which nobody can tell apart or
// remember; a name of words is what services give a thing the author did not name yet. Drawn
// from the id so it never has to be stored to be stable (it is stored anyway, as the draft's
// title, where the author may change it later).

const ADJECTIVES = [
  'amber', 'bold', 'brave', 'breezy', 'bright', 'calm', 'cheery', 'clever', 'cosmic', 'crisp',
  'dapper', 'daring', 'dusty', 'eager', 'early', 'fancy', 'fresh', 'frosty', 'gentle', 'glad',
  'golden', 'happy', 'hearty', 'honest', 'humble', 'jolly', 'keen', 'kind', 'leafy', 'lively',
  'lucky', 'lunar', 'merry', 'mighty', 'misty', 'mossy', 'nimble', 'noble', 'plucky', 'polite',
  'proud', 'quick', 'quiet', 'rapid', 'rosy', 'royal', 'rusty', 'sandy', 'shiny', 'silent',
  'sleek', 'smart', 'snowy', 'solid', 'steady', 'stormy', 'sunny', 'swift', 'tender', 'tidy',
  'velvet', 'vivid', 'warm', 'wise', 'witty', 'young', 'zesty',
];

const NOUNS = [
  'acorn', 'anchor', 'badger', 'beacon', 'bramble', 'canyon', 'cedar', 'clover', 'comet', 'delta',
  'dune', 'eagle', 'ember', 'falcon', 'fern', 'finch', 'fjord', 'garnet', 'glacier', 'grove',
  'harbor', 'hazel', 'heron', 'hollow', 'iris', 'island', 'ivory', 'jasper', 'juniper', 'kelp',
  'kestrel', 'lagoon', 'lantern', 'lotus', 'mango', 'maple', 'marble', 'meadow', 'nebula', 'nutmeg',
  'oak', 'orchid', 'otter', 'pebble', 'pine', 'prairie', 'quartz', 'quill', 'raven', 'reef',
  'river', 'saffron', 'sage', 'thistle', 'tulip', 'tundra', 'umber', 'valley', 'violet', 'walnut',
  'willow', 'wren', 'yarrow', 'zephyr',
];

/** the longest name a publication may be given */
export const MAX_REVISION_TITLE = 80;

function digest(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** the two words a seed (a draft's id) names: the same seed, the same words */
export function draftTitleOf(seed: string): string {
  const hash = digest(seed);
  return `${ADJECTIVES[hash % ADJECTIVES.length]}-${NOUNS[(hash >>> 8) % NOUNS.length]}`;
}

/** a publication's name as stored: trimmed, bounded; empty — none */
export function revisionTitleOf(title: unknown): string | null {
  if (typeof title !== 'string') return null;
  const trimmed = title.trim().slice(0, MAX_REVISION_TITLE);
  return trimmed || null;
}
