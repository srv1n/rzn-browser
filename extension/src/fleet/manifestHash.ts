import { sha256Hex } from './release_verify';

function compareCodePoints(a: string, b: string): number {
  // UTF-8 byte order equals code point order; JS default sort is UTF-16 order.
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done || y.done) return x.done === y.done ? 0 : x.done ? -1 : 1;
    const d = x.value.codePointAt(0)! - y.value.codePointAt(0)!;
    if (d !== 0) return d;
  }
}

function canonicalJson(value: unknown): string | undefined {
  if (Array.isArray(value)) return '[' + Array.from(value, item => canonicalJson(item) ?? 'null').join(',') + ']';
  if (value && typeof value === 'object') {
    // Serialize keys directly: a JS object would enumerate integer-like keys numerically,
    // and assigning `__proto__` to a plain object can lose that key entirely.
    const pairs: string[] = [];
    for (const key of Object.keys(value).sort(compareCodePoints)) {
      const encoded = canonicalJson((value as Record<string, unknown>)[key]);
      if (encoded !== undefined) pairs.push(JSON.stringify(key) + ':' + encoded);
    }
    return '{' + pairs.join(',') + '}';
  }
  return JSON.stringify(value);
}

/** Bare sha256 hex of sorted, compact JSON, matching Rust `manifest_content_hash`.
 * Checked-in manifests use safe integer numbers. JS JSON decoding loses precision for
 * larger integers and does not preserve serde_json's distinction between `1` and `1.0`.
 */
export async function manifestContentHash(manifest: unknown): Promise<string> {
  return sha256Hex(new TextEncoder().encode(canonicalJson(manifest)));
}
