/**
 * The `files` adapter: where media files live, beside the database (the core's `media/` folder in its data
 * directory). Paths are relative, with `/` between folders.
 */
export interface Files {
  put(path: string, data: Blob): Promise<void>;
  /** the file, or null when there is none */
  get(path: string): Promise<Blob | null>;
  delete(path: string): Promise<void>;
  list(folder: string): Promise<string[]>;
}

/** Files in memory, for tests. */
export function memoryFiles(): Files {
  const m = new Map<string, Blob>();
  return {
    put: async (p, d) => void m.set(p, d),
    get: async (p) => m.get(p) ?? null,
    delete: async (p) => void m.delete(p),
    list: async (f) => [...m.keys()].filter((k) => k.startsWith(`${f}/`)).map((k) => k.slice(f.length + 1)),
  };
}
