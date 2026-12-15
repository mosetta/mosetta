// The editor's version, as its modules' ids spell it: a test that names an editor module follows the
// package — a released editor is a new version, and its ids say so.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatTileId } from '@mosetta/core/naming';

const here = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'node_modules', '@mosetta', 'editor', 'package.json'), 'utf8'));

export const EDITOR_VERSION = version;

/** an editor module's full id: `editorId('component', 'page')` */
export const editorId = (type, name) => formatTileId({ pkg: '@mosetta/editor', version: EDITOR_VERSION, tile: name, facet: type });

/** Inspect the same published package that the render and editor fixtures build. */
export const KIT_ROOT = fs.realpathSync(path.resolve(here, '../../node_modules/@mosetta/ui-kit-react'));
export const { version: KIT_VERSION, repository: KIT_REPOSITORY } = JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'package.json'), 'utf8'));
