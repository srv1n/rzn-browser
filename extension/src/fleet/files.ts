// Files a helper-less run produces (screenshots, exports) live in the extension's
// origin-private file system: one folder per run, a size cap, oldest files evicted first.
// A full or unavailable store never fails a run. The folder is the index, so a restarted
// service worker finds a run's files by listing it.

export const FILE_REF_PREFIX = 'opfs:';
export const DEFAULT_STORE_CAP_BYTES = 200 * 1024 * 1024;

type FileHandle = { kind: 'file'; name: string; getFile(): Promise<File>; createWritable(): Promise<{ write(data: any): Promise<void>; close(): Promise<void> }> };
export type DirHandle = {
  kind: 'directory';
  name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterable<[string, DirHandle | FileHandle]>;
};

export interface StoredFile { ref: string; run_id: string; name: string; size: number; modified: number }
export type PutResult = { stored: true; ref: string } | { stored: false; ref: string; reason: string };

export interface FileStoreOptions {
  root?: () => Promise<DirHandle>;
  capBytes?: number;
}

const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_') || '_';
export const fileRef = (runId: string, name: string) => `${FILE_REF_PREFIX}${safe(runId)}/${safe(name)}`;

export function parseFileRef(ref: string): { runId: string; name: string } | null {
  if (!ref.startsWith(FILE_REF_PREFIX)) return null;
  const [runId, name, ...rest] = ref.slice(FILE_REF_PREFIX.length).split('/');
  return runId && name && rest.length === 0 ? { runId, name } : null;
}

const defaultRoot = async (): Promise<DirHandle> => {
  const dir = await (navigator as any).storage.getDirectory();
  return await dir.getDirectoryHandle('rzn-run-files', { create: true });
};

export function createFileStore(options: FileStoreOptions = {}) {
  const root = options.root ?? defaultRoot;
  const cap = options.capBytes ?? DEFAULT_STORE_CAP_BYTES;

  async function all(): Promise<StoredFile[]> {
    const top = await root();
    const found: StoredFile[] = [];
    for await (const [runName, entry] of top.entries()) {
      if (entry.kind !== 'directory') continue;
      for await (const [name, file] of (entry as DirHandle).entries()) {
        if (file.kind !== 'file') continue;
        const info = await (file as FileHandle).getFile();
        found.push({ ref: `${FILE_REF_PREFIX}${runName}/${name}`, run_id: runName, name, size: info.size, modified: info.lastModified });
      }
    }
    return found;
  }

  async function evictFor(incoming: number): Promise<boolean> {
    const files = (await all()).sort((a, b) => a.modified - b.modified);
    let total = files.reduce((sum, file) => sum + file.size, 0);
    const top = await root();
    for (const file of files) {
      if (total + incoming <= cap) break;
      const folder = await top.getDirectoryHandle(file.run_id);
      await folder.removeEntry(file.name);
      total -= file.size;
    }
    return total + incoming <= cap;
  }

  return {
    /** Stores one file; never throws. `stored: false` says why (too large, quota, no storage). */
    async put(runId: string, name: string, bytes: Uint8Array): Promise<PutResult> {
      const ref = fileRef(runId, name);
      try {
        if (bytes.byteLength > cap) return { stored: false, ref, reason: `file is larger than the ${cap} byte store` };
        if (!(await evictFor(bytes.byteLength))) return { stored: false, ref, reason: 'store is full' };
        const folder = await (await root()).getDirectoryHandle(safe(runId), { create: true });
        const writable = await (await folder.getFileHandle(safe(name), { create: true })).createWritable();
        await writable.write(bytes);
        await writable.close();
        return { stored: true, ref };
      } catch (error: any) {
        return { stored: false, ref, reason: error?.message || String(error) };
      }
    },

    /** A run's files, found by folder so a restarted worker still sees them. */
    async list(runId: string): Promise<StoredFile[]> {
      try {
        const folder = await (await root()).getDirectoryHandle(safe(runId));
        const found: StoredFile[] = [];
        for await (const [name, file] of folder.entries()) {
          if (file.kind !== 'file') continue;
          const info = await (file as FileHandle).getFile();
          found.push({ ref: `${FILE_REF_PREFIX}${safe(runId)}/${name}`, run_id: safe(runId), name, size: info.size, modified: info.lastModified });
        }
        return found.sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return [];
      }
    },

    async read(ref: string): Promise<File | null> {
      const parsed = parseFileRef(ref);
      if (!parsed) return null;
      try {
        const folder = await (await root()).getDirectoryHandle(parsed.runId);
        return await (await folder.getFileHandle(parsed.name)).getFile();
      } catch {
        return null;
      }
    },

    async removeRun(runId: string): Promise<void> {
      try { await (await root()).removeEntry(safe(runId), { recursive: true }); } catch { /* already gone */ }
    },

    async totalBytes(): Promise<number> {
      return (await all()).reduce((sum, file) => sum + file.size, 0);
    },
  };
}

export type FileStore = ReturnType<typeof createFileStore>;

/** A local grant comes from trusted device state, never from a job or page.
 * This store is separate from the unscoped comparison build's file tree. */
export interface LocalFileGrant {
  recipient: string;
  grantId: string;
  runId: string;
  kind: 'export' | 'screenshot';
  expiresAt: number;
}

// All grants share the same worker and OPFS budget. Serialize admission and
// writes so simultaneous saves cannot both spend the same free bytes.
let grantWrites = Promise.resolve();
function mutateGrant(work: () => Promise<boolean>) {
  const result = grantWrites.then(work).catch(() => false);
  grantWrites = result.then(() => {});
  return result;
}

async function grantedBytes(dir: DirHandle): Promise<number> {
  let total = 0;
  for await (const [, entry] of dir.entries()) {
    total += entry.kind === 'directory' ? await grantedBytes(entry) : (await entry.getFile()).size;
  }
  return total;
}

export async function openGrantedFiles(
  grant: LocalFileGrant,
  current: () => Promise<LocalFileGrant | null>,
  options: FileStoreOptions & {now?: () => number} = {},
) {
  const {recipient, grantId, runId, kind, expiresAt} = grant;
  if (!recipient || !grantId || !runId || runId !== safe(runId) ||
      !['export', 'screenshot'].includes(kind) || !Number.isSafeInteger(expiresAt)) throw new Error('Invalid file grant');
  const authorized = async (deleting = false) => {
    const live = await current();
    return live?.recipient === recipient && live.grantId === grantId && live.runId === runId &&
      live.kind === kind && live.expiresAt === expiresAt && (deleting || expiresAt > (options.now ?? Date.now)());
  };
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(
    ['rzn-local-files-v1', recipient, grantId, runId, kind, expiresAt])));
  const scope = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  const parent = options.root ?? (async () => {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle('rzn-granted-files', {create: true}) as unknown as DirHandle;
  });
  const root = async () => {
    if (!await authorized()) throw new Error('File access unavailable');
    return (await parent()).getDirectoryHandle(scope, {create: true});
  };
  const store = createFileStore({root, capBytes: options.capBytes});
  const valid = (name: string) => name.length > 0 && name === safe(name);
  return {
    save(name: string, bytes: Uint8Array) {
      return mutateGrant(async () => {
        if (!valid(name) || !await authorized()) return false;
        const cap = options.capBytes ?? DEFAULT_STORE_CAP_BYTES;
        if (bytes.byteLength > cap) return false;
        const used = await grantedBytes(await parent());
        const previous = await store.read(fileRef(runId, name));
        if (used - (previous?.size ?? 0) + bytes.byteLength > cap) return false;
        const result = await store.put(runId, name, bytes);
        if (!await authorized()) {
          await (await parent()).removeEntry(scope, {recursive: true});
          return false;
        }
        return result.stored;
      });
    },
    async read(name: string) {
      if (!valid(name) || !await authorized()) return null;
      const file = await store.read(fileRef(runId, name));
      return await authorized() ? file : null;
    },
    erase() {
      return mutateGrant(async () => {
        if (!await authorized(true)) return false;
        await (await parent()).removeEntry(scope, {recursive: true});
        return true;
      });
    },
  };
}
