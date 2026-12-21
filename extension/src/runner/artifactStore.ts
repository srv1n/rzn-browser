import { MAX_INLINE_LOCAL_RESULT_BYTES, type JobArtifactRef, type JobResult, type JsonObject } from '../fleet/jobContract';
import type { RunnerEvent } from './index';

export const MAX_LOCAL_RESULT_BYTES = 32 * 1024 * 1024;
export const JOB_ARTIFACT_CHUNK_BYTES = 512 * 1024;
const STORE_BYTES = 128 * 1024 * 1024;
const RECONNECT_MS = 2 * 60_000;
const encoder = new TextEncoder();

export type JobArtifactErrorCode = 'result_too_large' | 'artifact_too_large' | 'artifact_store_full' | 'invalid_artifact';
export class JobArtifactError extends Error {
  constructor(readonly code: JobArtifactErrorCode) { super(code); }
}

export interface JobArtifactChunk {
  artifact: JobArtifactRef;
  offset: number;
  bytes_b64: string;
  done: boolean;
}

interface ArtifactStoreOptions {
  now?: () => number;
  inlineBytes?: number;
  hardBytes?: number;
  capacityBytes?: number;
}

interface StoredArtifact { ref: JobArtifactRef; bytes: Uint8Array<ArrayBuffer> }
interface Scope { items: Map<string, StoredArtifact>; expiresAt?: number }

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function snapshotData(raw: unknown): JsonObject | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const data = raw as JsonObject;
  const snapshot = Object.fromEntries(['dom_hash', 'dom_excerpt', 'screenshot_b64', 'snapshots']
    .filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
  return Object.keys(snapshot).length ? snapshot : undefined;
}

/** A worker-local transfer buffer. The port supplies the owner; an artifact URI grants no access. */
export function createJobArtifactStore({
  now = Date.now, inlineBytes = MAX_INLINE_LOCAL_RESULT_BYTES,
  hardBytes = MAX_LOCAL_RESULT_BYTES, capacityBytes = STORE_BYTES,
}: ArtifactStoreOptions = {}) {
  const scopes = new Map<string, Scope>();
  let heldBytes = 0;
  const scopeKey = (owner: string, jobId: string) => JSON.stringify([owner, jobId]);

  function remove(key: string, scope: Scope) {
    if (scopes.get(key) !== scope) return;
    scopes.delete(key);
    for (const item of scope.items.values()) heldBytes -= item.bytes.byteLength;
    scope.items.clear();
  }

  function expire() {
    const at = now();
    for (const [key, scope] of scopes) {
      if (scope.expiresAt !== undefined && scope.expiresAt <= at) remove(key, scope);
    }
  }

  return {
    /** Open only from the queue's execution closure, with the authenticated requester identity. */
    open(owner: string, jobId: string, deadlineAt?: number) {
      expire();
      const key = scopeKey(owner, jobId);
      if (!owner || !jobId || scopes.has(key)) throw new JobArtifactError('invalid_artifact');
      const scope: Scope = { items: new Map() };
      scopes.set(key, scope);
      let finishing = false;

      function ensureOpen() {
        if (scopes.get(key) !== scope || scope.expiresAt !== undefined) throw new JobArtifactError('invalid_artifact');
      }

      function store(id: string, kind: JobArtifactRef['kind'], mediaType: string, bytes: Uint8Array, copy = false) {
        ensureOpen();
        expire();
        if (!id || scope.items.has(id)) throw new JobArtifactError('invalid_artifact');
        if (bytes.byteLength > hardBytes) throw new JobArtifactError('artifact_too_large');
        if (heldBytes + bytes.byteLength > capacityBytes) throw new JobArtifactError('artifact_store_full');
        const ref = {
          id, kind, uri: `rzn-artifact:${crypto.randomUUID()}`,
          media_type: mediaType, byte_count: bytes.byteLength,
        };
        // Screenshot arrays belong to the caller. JSON payloads are newly encoded for this store.
        const owned = copy ? new Uint8Array(bytes) : bytes as Uint8Array<ArrayBuffer>;
        scope.items.set(id, { ref, bytes: owned });
        heldBytes += owned.byteLength;
        return ref;
      }

      function availableId(base: string) {
        let id = base;
        for (let n = 2; scope.items.has(id); n++) id = `${base}-${n}`;
        return id;
      }

      return {
        captureScreenshot(event: RunnerEvent): string | undefined {
          if (event.type !== 'screenshot') return undefined;
          const { step_id: id, format, bytes } = event;
          if (finishing || typeof id !== 'string' || !(bytes instanceof Uint8Array) || bytes.length === 0 ||
              (format !== 'png' && format !== 'jpeg' && format !== 'webp')) throw new JobArtifactError('invalid_artifact');
          return store(id, 'screenshot', `image/${format}`, bytes, true).uri;
        },

        async finalize(result: JobResult): Promise<JobResult> {
          ensureOpen();
          if (finishing) throw new JobArtifactError('invalid_artifact');
          finishing = true;
          try {
            const encoded = encoder.encode(JSON.stringify(result.run_result));
            if (encoded.byteLength > hardBytes) throw new JobArtifactError('result_too_large');
            const snapshot = snapshotData(result.run_result.debug?.raw);
            if (snapshot) store(availableId('snapshot'), 'snapshot', 'application/json', encoder.encode(JSON.stringify(snapshot)));

            let run_result = result.run_result;
            if (encoded.byteLength > inlineBytes) {
              store(availableId('result'), 'oversize_output', 'application/json', encoded);
              const { version, run_id, workflow_id, status } = run_result;
              // The host restores the complete RunResult from the artifact before replying.
              run_result = { version, run_id, workflow_id, status };
            }

            const artifacts = await Promise.all([...scope.items.values()].map(async item => {
              const digest = await crypto.subtle.digest('SHA-256', item.bytes);
              item.ref.sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
              return { ...item.ref };
            }));
            ensureOpen();
            scope.expiresAt = Math.max(deadlineAt ?? 0, now()) + RECONNECT_MS;
            return { ...result, run_result, artifacts };
          } catch (error) {
            remove(key, scope);
            throw error;
          }
        },

        discard() { remove(key, scope); },
      };
    },

    /** Read only finalized artifacts, in bounded chunks for the native port. */
    readChunk(owner: string, jobId: string, artifactId: string, offset: number): JobArtifactChunk | undefined {
      expire();
      const scope = scopes.get(scopeKey(owner, jobId));
      const item = scope?.expiresAt !== undefined ? scope.items.get(artifactId) : undefined;
      if (!item || !Number.isSafeInteger(offset) || offset < 0 || offset >= item.bytes.byteLength) return undefined;
      const end = Math.min(offset + JOB_ARTIFACT_CHUNK_BYTES, item.bytes.byteLength);
      return { artifact: { ...item.ref }, offset, bytes_b64: base64(item.bytes.subarray(offset, end)), done: end === item.bytes.byteLength };
    },
  };
}
