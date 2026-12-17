/**
 * @doc SafeMarkdown
 *
 * Zero-HTML Markdown parser (`SafeMarkdown`) and React renderer (`SafeMarkdownView`) with strict
 * `http:`, `https:`, and `mailto:` link validation and zero `dangerouslySetInnerHTML`. Import the
 * granular stylesheet `@mosetta/app-kit/markdown.css` alongside `SafeMarkdownView`.
 */

export { SafeMarkdown } from './markdown/safeMarkdown';
export type { TMarkdownBlock, TMarkdownInline } from './markdown/safeMarkdown';
export { SafeMarkdownView } from './markdown/safeMarkdownView';
export type { ISafeMarkdownViewProps } from './markdown/safeMarkdownView';
