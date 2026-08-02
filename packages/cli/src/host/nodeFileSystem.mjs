import fs from 'node:fs';
import { FileSystem } from '@distrojs/build/fileSystem';

/**
 * Node implementation of the file port: the real FS, read-only.
 *
 * Resolution no longer lives here: `createRequire` contexts died together with the `resolve`
 * method — packages are resolved by `PackagesResolver` from the scanner catalog, identically in
 * all environments.
 */
export class NodeFileSystem extends FileSystem {
  readFile(file, encoding = null) {
    return encoding ? fs.readFileSync(file, encoding) : fs.readFileSync(file);
  }

  exists(file) {
    return fs.existsSync(file);
  }

  readDir(dir) {
    return fs.readdirSync(dir, { withFileTypes: true })
      .map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
  }

  isDirectory(dir) {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  }

  realPath(file) {
    return fs.realpathSync(file);
  }

  mtimeMs(file) {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return null;
    }
  }

}
