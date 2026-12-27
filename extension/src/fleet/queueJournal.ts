import type { KeyValueStore } from './catalog';
import type { JobEnvelope, JsonObject } from './contract';
import type { QueueReply } from './queue';

export const QUEUE_JOURNAL_KEY = 'fleet.queue.v1';
// Leave room for fleet state, tab ownership and unrelated chrome.storage.session data.
export const MAX_QUEUE_JOURNAL_BYTES = 8 * 1024 * 1024;
const statuses = new Set(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'interrupted', 'backpressure']);

export interface QueueJournalEntry {
  requester: string;
  site: string;
  fingerprint: string;
  deadline: number;
  waitUntil: number;
  reply: Omit<QueueReply, 'result'>;
  forgetAt?: number;
  rerun?: boolean;
  cut?: boolean;
  leaseMs?: number;
  /** Its run began, so it may have done something. */
  started?: boolean;
  /** Only waiting jobs have executable data. The hash keys the shared manifest. */
  job?: Omit<JobEnvelope, 'manifest'>;
}

export interface QueueJournal {
  version: 1;
  id: string;
  entries: QueueJournalEntry[];
  manifests: Record<string, JsonObject>;
}

export async function readQueueJournal(session: KeyValueStore): Promise<QueueJournal> {
  const stored = await session.get<QueueJournal>(QUEUE_JOURNAL_KEY);
  if (stored === undefined) return {version: 1, id: crypto.randomUUID(), entries: [], manifests: {}};
  if (!stored || stored.version !== 1 || typeof stored.id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(stored.id) || !Array.isArray(stored.entries) ||
    !stored.manifests || typeof stored.manifests !== 'object' || Array.isArray(stored.manifests)) {
    throw new Error('invalid queue journal');
  }
  const ids = new Set<string>();
  for (const entry of stored.entries) {
    if (!entry || typeof entry.requester !== 'string' || typeof entry.fingerprint !== 'string' ||
      typeof entry.site !== 'string' || !Number.isSafeInteger(entry.deadline) || !Number.isSafeInteger(entry.waitUntil) ||
      typeof entry.reply?.job_id !== 'string' || !statuses.has(entry.reply.status) ||
      Object.hasOwn(entry.reply, 'result')) throw new Error('invalid queue journal entry');
    const id = JSON.stringify([entry.requester, entry.reply.job_id]);
    if (ids.has(id)) throw new Error('duplicate queue journal entry');
    ids.add(id);
    if (entry.reply.status === 'queued') {
      if (entry.job?.job_id !== entry.reply.job_id ||
        !/^[a-f0-9]{64}$/.test(entry.job.workflow_hash) || !Object.hasOwn(stored.manifests, entry.job.workflow_hash)) {
        throw new Error('missing queued manifest');
      }
    } else if (entry.reply.status !== 'running' && !Number.isSafeInteger(entry.forgetAt)) {
      throw new Error('invalid queue journal terminal entry');
    }
  }
  return stored;
}

export function queueJournalFits(snapshot: QueueJournal): boolean {
  // storage.session charges for in-memory storage; use an upper bound for UTF-16
  // strings while budgeting below Chrome's quota.
  return JSON.stringify(snapshot).length * 2 <= MAX_QUEUE_JOURNAL_BYTES;
}
