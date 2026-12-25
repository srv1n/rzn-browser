// Fleet control-plane wire types, hand-mirrored from `rzn_contracts::fleet`
// (crates/rzn_contracts/src/fleet.rs). Field names are the wire names. The Rust side pins them
// with snapshot tests; `contract.test.ts` holds copies of those snapshots typed against these
// interfaces. Drift risk: the copies must be refreshed by hand when the Rust snapshots change.
// Fields the Rust side marks `#[serde(default)]` are optional on read.

export const FLEET_PROTOCOL = 'rzn.fleet';
export const DEFAULT_LANE = 'mine';
/** Failure class for a job whose browser was not connected: requeued without spending an attempt. */
export const BROWSER_UNAVAILABLE = 'browser_unavailable';

export const ERROR_CODES = {
  DEVICE_REVOKED: 'device_revoked',
  DEVICE_DORMANT: 'device_dormant',
  JOB_NOT_CLAIMED_BY_DEVICE: 'job_not_claimed_by_device',
  ENROLLMENT_CODE_INVALID: 'enrollment_code_invalid',
} as const;

export interface FleetError {
  code: string;
  message: string;
}

export interface FleetEnrollRequest {
  code: string;
  device_name: string;
  platform: string;
  capabilities: string[];
  cli_version: string;
  extension_version: string;
}

export interface FleetEnrollResponse {
  device_id: string;
  device_token: string;
  user_id: string;
  user_email?: string | null;
  poll_interval_seconds?: number;
  server_time_ms?: number;
}

/** One site account a browser reports holding. `account` is the bare lowercase handle. */
export interface DeviceAccount {
  /** Site family: `x`, `reddit` or `linkedin`. */
  system: string;
  account: string;
  /** `whoami` (read from the logged-in page) or `typed` (entered by the person). */
  source: string;
  checked_at_ms: number;
}

export interface DeviceHealth {
  browser_running: boolean;
  extension_bridge_up: boolean;
  readiness_cause: string | null;
  cli_version: string;
  extension_version: string | null;
  uptime_seconds: number;
  running_job_ids: string[];
  accounts: DeviceAccount[];
}

export interface FleetPollRequest {
  health: DeviceHealth;
  active_job_ids: string[];
  max_jobs: number;
  /** Hash of the catalog the device holds; null when it holds none. */
  catalog_hash: string | null;
  sites_cleared: string[];
}

export interface FleetJobAssignment {
  job_id: string;
  workflow_id: string;
  workflow_hash: string;
  params: unknown;
  priority?: number;
  single_delivery?: boolean;
  execution_deadline_seconds?: number;
  lease_expires_at_ms?: number;
  /** `mine`, `team` or `pool`. */
  lane?: string;
  contract?: string | null;
}

export interface FleetSitePause {
  system: string;
  /** End of the pause; null for a login wall, which lasts until reported cleared. */
  until_ms?: number | null;
  /** `site_challenge` or `auth_wall`. */
  reason: string;
}

export type FleetDeviceStatus = 'active' | 'dormant' | 'revoked';

export interface FleetPollResponse {
  jobs?: FleetJobAssignment[];
  cancellations?: string[];
  poll_interval_seconds?: number;
  device_status: FleetDeviceStatus;
  catalog_changed?: boolean;
  sites_paused?: FleetSitePause[];
  min_extension_version?: string | null;
  extension_download_url?: string | null;
}

export interface FleetCatalogEntry {
  workflow_id: string;
  content_hash: string;
  /** `active`, `paused` or `retired`. */
  status: string;
  paused_reason?: string | null;
  system?: string;
}

export interface FleetCatalog {
  catalog_hash: string;
  workflows?: FleetCatalogEntry[];
}

export interface FleetWorkflowFetchResponse {
  workflow_id: string;
  content_hash: string;
  manifest: unknown;
}

export type FleetJobTerminalStatus = 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'aborted';

/** `rzn_contracts::workflow::RunResult`; only the always-present fields are typed. */
export interface RunResultLike {
  version: string;
  run_id: string;
  workflow_id: string;
  status: string;
  [key: string]: unknown;
}

export interface FleetResultPost {
  job_id: string;
  status: FleetJobTerminalStatus;
  run_result: RunResultLike;
  error?: string | null;
  started_at_ms?: number;
  finished_at_ms?: number;
  lease_expires_at_ms?: number | null;
}

export interface FleetResultAck {
  ok?: boolean;
  job_status: string;
  deduped?: boolean;
}

/** Read a fleet error body: `{"error": {code, message}}` or a bare `{code, message}`. */
export function parseFleetError(body: string): FleetError | null {
  try {
    const value = JSON.parse(body);
    const err = value && typeof value === 'object' && value.error && typeof value.error === 'object' ? value.error : value;
    if (err && typeof err.code === 'string') {
      return { code: err.code, message: typeof err.message === 'string' ? err.message : '' };
    }
  } catch {
    // not JSON
  }
  return null;
}

export * from './jobContract';
export { manifestContentHash } from './manifestHash';

const READS: unknown[] = ['read_only', 'external_read'];
const HARMLESS: unknown[] = [...READS, 'network_access', 'browser_state', 'auth'];

/** `rzn_contracts::workflow::only_reads`: a manifest's `side_effects` name a read and nothing that may write. */
export function onlyReads(sideEffects: unknown): boolean {
  const classes = Array.isArray(sideEffects) ? sideEffects.map(effect => effect?.class ?? effect) : [];
  return classes.some(name => READS.includes(name)) && classes.every(name => HARMLESS.includes(name));
}
