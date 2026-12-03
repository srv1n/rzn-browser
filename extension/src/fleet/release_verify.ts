// Extension release list (`latest.json`, open-pool spec section 4.4) and its signature check.
//
// latest.json = { version, files: [{ path, sha256, bytes }], signature }
//
// The signature is Ed25519 over the UTF-8 bytes of the canonical JSON of { version, files }:
//   - object keys sorted by code unit order at every level ("bytes" < "path" < "sha256"),
//   - `files` sorted by `path` (code unit order),
//   - no whitespace, standard JSON.stringify escaping,
//   - `sha256` lowercase hex, `bytes` an integer.
// `signature` is the 64-byte signature in standard base64. The public key is the raw 32-byte key in
// standard base64 (`release_key.ts`). The release script (`scripts/release.ts`) signs with this same
// canonicalization, so both sides share this module.

export type ReleaseFile = { path: string; sha256: string; bytes: number };
export type ReleaseList = { version: string; files: ReleaseFile[]; signature: string };

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) {
      out[key] = canonicalValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** The exact string that is signed. */
export function canonicalReleaseJson(version: string, files: ReleaseFile[]): string {
  const sorted = [...files]
    .map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return JSON.stringify(canonicalValue({ version, files: sorted }));
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** True only when `signature` is a valid Ed25519 signature of the list by `publicKeyB64`. */
export async function verifyReleaseList(list: ReleaseList, publicKeyB64: string): Promise<boolean> {
  if (!list || typeof list.version !== 'string' || !Array.isArray(list.files) || typeof list.signature !== 'string') {
    return false;
  }
  for (const f of list.files) {
    if (!f || typeof f.path !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256) || !Number.isInteger(f.bytes)) return false;
  }
  try {
    const key = await crypto.subtle.importKey('raw', base64ToBytes(publicKeyB64), { name: 'Ed25519' }, false, ['verify']);
    const data = new TextEncoder().encode(canonicalReleaseJson(list.version, list.files));
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, base64ToBytes(list.signature), data);
  } catch {
    return false;
  }
}

/** Lowercase hex sha256 of `bytes`, for checking each downloaded file against the list. */
export async function sha256Hex(bytes: BufferSource): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}
