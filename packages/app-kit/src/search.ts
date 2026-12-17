/**
 * @doc Search
 *
 * Portable, zero-dependency fuzzy search (`@mosetta/app-kit/search`) shared between browser UIs
 * and ServerActions. Tolerates wrong keyboard layout (`qwerty` <-> `йцукен`) and small typos
 * (optimal string alignment) while ranking exact prefix, word-initial, substring, and scatter
 * matches first.
 */

export { matchPath, wordStarts } from './search/pathMatch';
export type { IRankedSearchMatch, ISearchMatch } from './search/pathMatch';
export { editDistance, fuzzySearch, matchFuzzy, otherLayout, rankFuzzy } from './search/fuzzySearch';
