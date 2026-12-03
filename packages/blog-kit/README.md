# @mosetta/blog-kit

The `@mosetta/blog-kit` tile palette: the blocks a blog needs on top of the ui-kit.

- **articleList** — the list of articles under a route prefix. Its entries are supplied by the
  server before a render (title, description, cover and date from each page's own metadata), so
  a public page never fetches anything from the browser.
- **slider** — a horizontal, snap-scrolling strip of its child blocks (images, usually).
- **script** — an external `<script>` tag in the head with any attributes: where a site's
  analytics snippet goes, once, in the layout every page embeds.

Text, headings, lists, quotes and images come from `@mosetta/ui-kit-react`.
