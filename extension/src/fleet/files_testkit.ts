import type { DirHandle } from './files';

// A tiny in-memory origin-private file system.
export function memoryRoot(opts: { failWrites?: boolean } = {}): { root: () => Promise<DirHandle>; clock: { t: number } } {
  const clock = { t: 1000 };
  const mkDir = (name: string): DirHandle => {
    const dirs = new Map<string, DirHandle>();
    const files = new Map<string, { data: Uint8Array; modified: number }>();
    const dir: DirHandle = {
      kind: 'directory', name,
      async getDirectoryHandle(n, o) {
        if (!dirs.has(n)) { if (!o?.create) throw new Error('NotFoundError'); dirs.set(n, mkDir(n)); }
        return dirs.get(n)!;
      },
      async getFileHandle(n, o) {
        if (!files.has(n)) { if (!o?.create) throw new Error('NotFoundError'); files.set(n, { data: new Uint8Array(), modified: 0 }); }
        return {
          kind: 'file', name: n,
          async getFile() { const f = files.get(n)!; return { size: f.data.byteLength, lastModified: f.modified, name: n } as any; },
          async createWritable() {
            return {
              async write(d: Uint8Array) { if (opts.failWrites) throw new Error('QuotaExceededError'); files.set(n, { data: d, modified: ++clock.t }); },
              async close() {},
            };
          },
        };
      },
      async removeEntry(n) { if (!dirs.delete(n) && !files.delete(n)) throw new Error('NotFoundError'); },
      async *entries() {
        for (const [n, d] of dirs) yield [n, d] as any;
        for (const n of files.keys()) yield [n, await dir.getFileHandle(n)] as any;
      },
    };
    return dir;
  };
  const top = mkDir('root');
  return { root: async () => top, clock };
}

