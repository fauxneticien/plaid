/** The `files` adapter for Node and Electron: a folder on disk (the core's data directory). */
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Files } from './files.ts';

export function nodeFiles(root: string): Files {
  return {
    async put(path, data) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), new Uint8Array(await data.arrayBuffer()));
    },
    async get(path) {
      try {
        return new Blob([await readFile(join(root, path))]);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    },
    delete: (path) => rm(join(root, path), { force: true }),
    list: (folder) => readdir(join(root, folder)).catch(() => []),
  };
}
