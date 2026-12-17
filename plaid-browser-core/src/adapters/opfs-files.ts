/**
 * The `files` adapter for the browser: files in the origin-private file system, under `plaid-files/`.
 * Works from a worker or a page (createWritable: Chromium, Firefox ≥ 111, Electron).
 */
import type { Files } from './files.ts';

async function folderOf(path: string, create: boolean): Promise<[FileSystemDirectoryHandle, string] | null> {
  let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('plaid-files', { create: true });
  const parts = path.split('/');
  const name = parts.pop()!;
  try {
    for (const p of parts) dir = await dir.getDirectoryHandle(p, { create });
  } catch (e) {
    if ((e as DOMException).name === 'NotFoundError') return null;
    throw e;
  }
  return [dir, name];
}

export function opfsFiles(): Files {
  return {
    async put(path, data) {
      const [dir, name] = (await folderOf(path, true))!;
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await w.write(data);
      await w.close();
    },
    async get(path) {
      const at = await folderOf(path, false);
      if (!at) return null;
      try {
        return await (await at[0].getFileHandle(at[1])).getFile();
      } catch (e) {
        if ((e as DOMException).name === 'NotFoundError') return null;
        throw e;
      }
    },
    async delete(path) {
      const at = await folderOf(path, false);
      if (at) await at[0].removeEntry(at[1]).catch(() => {});
    },
    async list(folder) {
      const at = await folderOf(`${folder}/x`, false);
      if (!at) return [];
      const out: string[] = [];
      for await (const name of (at[0] as any).keys()) out.push(name);
      return out;
    },
  };
}
