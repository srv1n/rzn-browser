import { manifestContentHash } from './catalog';
import type { FleetJobAssignment } from './contract';

export const REVIEWED_DIGEST = 'sha256:536110a0daa8e5f0b78c46b345071915ee05358c96f4f5ebb29cd738bdcd12d3';

export interface PersonalReadGrant {
  namespace: 'personal';
  workflowId: string;
  digest: string;
  origin: string;
  account: string;
  effect: 'reviewed_public_read';
  expiresAtMs?: number;
}

// Preinstalled only in the isolated fixture. A catalog entry, manifest effect
// declaration or local enrollment is never a personal-cloud grant.
export const demoPersonalRead: Readonly<PersonalReadGrant> = Object.freeze({
  namespace: 'personal',
  workflowId: 'reddit/listing',
  digest: REVIEWED_DIGEST,
  origin: 'https://old.reddit.com',
  account: 'guest',
  effect: 'reviewed_public_read',
});

export function permitsPersonalRead(grant: PersonalReadGrant | null, now: number): boolean {
  return grant?.namespace === 'personal'
    && grant.workflowId === demoPersonalRead.workflowId
    && grant.digest === REVIEWED_DIGEST
    && grant.origin === demoPersonalRead.origin
    && grant.account === demoPersonalRead.account
    && grant.effect === 'reviewed_public_read'
    && (grant.expiresAtMs === undefined || Number.isSafeInteger(grant.expiresAtMs) && grant.expiresAtMs > now);
}

export class JobRejection extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
export function requireJob(ok: unknown, code: string, reason: string): asserts ok {
  if (!ok) throw new JobRejection(code, reason);
}

// The shared hash canonicalizer builds plain objects: a "__proto__" key
// would not survive assignment. Never trust a digest that omits input bytes.
function hashable(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return true;
  if (Array.isArray(value)) return value.every(hashable);
  return typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]' &&
    Object.entries(value).every(([key, item]) => key !== '__proto__' && hashable(item));
}

export async function verifiedRevision<T extends { id: string }>(manifest: T, id: string, digest: string): Promise<T> {
  // Execute only the snapshot whose executable bytes we checked.
  const revision = structuredClone(manifest);
  requireJob(revision?.id === id && hashable(revision) && 'sha256:' + await manifestContentHash(revision) === digest,
    'workflow_digest_mismatch', 'Workflow differs from the approved revision');
  return revision;
}

interface LocalScope {
  pairing: string;
  origin: string;
  account: string;
  action: 'execute_script';
}
export interface LocalCodeGrant extends LocalScope {
  namespace: 'user';
  workflowId: string;
  digest: string;
  inputsDigest: string;
}

// This capability is separate from the packaged demo resolver. Its caller must
// supply the authenticated desktop context and a reader for the enrolled file;
// neither the reader nor the grant is ever deserialized from an assignment.
export async function verifyEnrolledLocalScript<T extends { id: string }>(
  job: FleetJobAssignment,
  context: LocalScope & {source: 'local' | 'fleet'},
  grant: LocalCodeGrant,
  readEnrolled: () => Promise<T>,
) {
  const { workflow_id, workflow_hash, params } = structuredClone(job);
  requireJob(context.source === 'local' && Object.keys(job).every(k => ['job_id', 'workflow_id', 'workflow_hash', 'params'].includes(k))
    && grant?.namespace === 'user' && /^desktop:[0-9a-f]{64}$/.test(context.pairing)
    && context.account?.trim() && context.origin?.startsWith('https://') && new URL(context.origin).origin === context.origin
    && context.pairing === grant.pairing && context.origin === grant.origin && context.account === grant.account
    && context.action === 'execute_script' && grant.action === context.action
    && workflow_id === grant.workflowId && workflow_hash === grant.digest
    && params && typeof params === 'object' && !Array.isArray(params) && hashable(params)
    && 'sha256:' + await manifestContentHash(params) === grant.inputsDigest,
    'outside_grant', 'Local script needs approval for this pairing, revision and scope');
  return { manifest: await verifiedRevision(await readEnrolled(), workflow_id, workflow_hash), params };
}
