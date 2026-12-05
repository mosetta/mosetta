import { readFile } from 'node:fs/promises';

const pages = ['home', 'site', 'start', 'github'];

/** Publish the cabinet's authored blueprints with the version of the cabinet that ships them. */
export async function systemPages({ version }) {
  return Promise.all(pages.map(async (name) => {
    const meta = JSON.parse(await readFile(new URL(`./pages/${name}/page.json`, import.meta.url), 'utf8'));
    const raw = await readFile(new URL(`./pages/${name}/versions/${meta.live}.json`, import.meta.url), 'utf8');
    const document = JSON.parse(raw, (key, value) => (key === 'reference' || key === 'fallback') && typeof value === 'string'
      ? value.replace(/^@mosetta\/cabinet@\d+\.\d+\.\d+\//, `@mosetta/cabinet@${version}/`)
      : value);
    return { kind: 'pages', name, document };
  }));
}
