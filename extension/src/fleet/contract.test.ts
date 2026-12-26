import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  onlyReads,
  ERROR_CODES,
  FLEET_PROTOCOL,
  MAX_JOB_FRAME_BYTES,
  manifestContentHash,
  parseFleetError,
  parseJobEnvelope,
  parseJobMessage,
  type DeviceHealth,
  type FleetEnrollRequest,
  type FleetEnrollResponse,
  type FleetJobAssignment,
  type FleetPollRequest,
  type FleetPollResponse,
  type FleetResultPost,
  type FleetWorkflowFetchResponse,
  type JobEnvelope,
} from './contract';

// Snapshots copied from the tests in crates/rzn_contracts/src/fleet.rs. Typing them against the
// interfaces makes `tsc` fail when a field is renamed here; refresh the copies by hand when the
// Rust snapshots change (drift risk noted in the BFL-T-0035 report).

const enrollRequest: FleetEnrollRequest = {
  code: 'otc_abc123',
  device_name: 'sarav-mbp',
  platform: 'darwin',
  capabilities: ['extension_actor', 'cdp'],
  cli_version: '0.4.1',
  extension_version: '1.2.0',
};
const enrollResponse: FleetEnrollResponse = {
  device_id: 'dev_42',
  device_token: 'fld_secret',
  user_id: 'usr_1',
  user_email: 'me@example.com',
  poll_interval_seconds: 15,
  server_time_ms: 1_720_000_000_000,
};
const health: DeviceHealth = {
  browser_running: true,
  extension_bridge_up: true,
  readiness_cause: 'bridge_up',
  cli_version: '0.4.1',
  extension_version: '1.2.0',
  uptime_seconds: 3600,
  running_job_ids: ['job_1'],
  accounts: [{ system: 'x', account: 'alice', source: 'whoami', checked_at_ms: 5 }],
};
const pollRequest: FleetPollRequest = {
  health: { ...health, readiness_cause: null, extension_version: null, running_job_ids: [], accounts: [] },
  active_job_ids: ['job_1', 'job_2'],
  max_jobs: 2,
  catalog_hash: 'abc',
  sites_cleared: ['x'],
};
const assignment: FleetJobAssignment = {
  job_id: 'job_1',
  workflow_id: 'wf_1',
  workflow_hash: 'sha256:deadbeef',
  params: { query: 'shoes' },
  priority: 5,
  single_delivery: true,
  execution_deadline_seconds: 300,
  lease_expires_at_ms: 1_720_000_300_000,
  lane: 'mine',
  contract: 'rzn.items/v2',
};
const pollResponse: FleetPollResponse = {
  jobs: [{ ...assignment, contract: null }],
  cancellations: ['job_9'],
  poll_interval_seconds: 15,
  device_status: 'active',
  catalog_changed: true,
  sites_paused: [{ system: 'x', until_ms: null, reason: 'auth_wall' }],
  min_extension_version: '0.4.0',
  extension_download_url: 'https://example.test/ext.zip',
};
const fetchResponse: FleetWorkflowFetchResponse = {
  workflow_id: 'wf_1',
  content_hash: 'sha256:cafef00d',
  manifest: { schema_version: 'rzn.workflow_manifest', id: 'wf_1' },
};
const resultPost: FleetResultPost = {
  job_id: 'job_1',
  status: 'timed_out',
  run_result: { version: 'rzn.run_result', run_id: 'run_1', workflow_id: 'wf_1', status: 'succeeded' },
  error: 'deadline exceeded',
  started_at_ms: 1_720_000_000_000,
  finished_at_ms: 1_720_000_300_000,
  lease_expires_at_ms: 1_720_000_300_000,
};

describe('fleet contract field names', () => {
  it('pins the wire field names of each shape', () => {
    expect(Object.keys(enrollRequest)).toEqual(['code', 'device_name', 'platform', 'capabilities', 'cli_version', 'extension_version']);
    expect(Object.keys(enrollResponse)).toEqual(['device_id', 'device_token', 'user_id', 'user_email', 'poll_interval_seconds', 'server_time_ms']);
    expect(Object.keys(health)).toEqual([
      'browser_running', 'extension_bridge_up', 'readiness_cause', 'cli_version', 'extension_version',
      'uptime_seconds', 'running_job_ids', 'accounts',
    ]);
    expect(Object.keys(health.accounts[0])).toEqual(['system', 'account', 'source', 'checked_at_ms']);
    expect(Object.keys(pollRequest)).toEqual(['health', 'active_job_ids', 'max_jobs', 'catalog_hash', 'sites_cleared']);
    expect(Object.keys(assignment)).toEqual([
      'job_id', 'workflow_id', 'workflow_hash', 'params', 'priority', 'single_delivery',
      'execution_deadline_seconds', 'lease_expires_at_ms', 'lane', 'contract',
    ]);
    expect(Object.keys(pollResponse)).toEqual([
      'jobs', 'cancellations', 'poll_interval_seconds', 'device_status', 'catalog_changed', 'sites_paused',
      'min_extension_version', 'extension_download_url',
    ]);
    expect(Object.keys(fetchResponse)).toEqual(['workflow_id', 'content_hash', 'manifest']);
    expect(Object.keys(resultPost)).toEqual([
      'job_id', 'status', 'run_result', 'error', 'started_at_ms', 'finished_at_ms', 'lease_expires_at_ms',
    ]);
  });

  it('pins the protocol and error codes', () => {
    expect(FLEET_PROTOCOL).toBe('rzn.fleet');
    expect(ERROR_CODES).toEqual({
      DEVICE_REVOKED: 'device_revoked',
      DEVICE_DORMANT: 'device_dormant',
      JOB_NOT_CLAIMED_BY_DEVICE: 'job_not_claimed_by_device',
      ENROLLMENT_CODE_INVALID: 'enrollment_code_invalid',
    });
  });

  it('reads both error envelopes', () => {
    expect(parseFleetError('{"error":{"code":"device_revoked","message":"gone"}}')).toEqual({ code: 'device_revoked', message: 'gone' });
    expect(parseFleetError('{"code":"device_dormant","message":"idle"}')).toEqual({ code: 'device_dormant', message: 'idle' });
    expect(parseFleetError('<html>')).toBeNull();
  });
});

const fixtureBase = new URL('../../../crates/rzn_contracts/src/job_fixtures/', import.meta.url);
function readFixture(name: string) {
  return JSON.parse(readFileSync(new URL(name, fixtureBase), 'utf8'));
}
const workflowRoot = fileURLToPath(new URL('../../../workflows/', import.meta.url));

function workflowManifests(directory: string, relative = ''): [string, unknown][] {
  const manifests: [string, unknown][] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const name = relative + entry.name;
    if (entry.isDirectory()) {
      manifests.push(...workflowManifests(path, name + '/'));
    } else if (entry.isFile() && name.endsWith('.json')) {
      const value = JSON.parse(readFileSync(path, 'utf8'));
      if (value?.schema_version === 'rzn.workflow_manifest') manifests.push([name, value]);
    }
  }
  return manifests;
}

const roundtrip = readFixture('roundtrip.json');
const localJob: JobEnvelope = roundtrip[0].job;

describe('whole-job contract', () => {
  it('job_contract_roundtrip', () => {
    for (const fixture of roundtrip) {
      const parsed = parseJobMessage(fixture);
      expect(parsed).toEqual(fixture);
      expect(parseJobMessage(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    }
    const submit = roundtrip[0];
    const completed = roundtrip[4];
    for (const invalid of [
      { ...submit, reply_to: 'caller-chosen' },
      { ...submit, source: 'local' },
      { ...submit, job: { ...localJob, source: 'local' } },
      { ...submit, job: { ...localJob, reply_to: 'caller-chosen' } },
      { ...submit, job: { ...localJob, reply_address: 'caller-chosen' } },
      { ...submit, job: { ...localJob, options: { ...localJob.options, extra: true } } },
      { ...submit, job: { ...localJob, options: { deadline_ms: null } } },
      { ...submit, job: { ...localJob, options: { step_rpc_grace_ms: Number.MAX_SAFE_INTEGER + 1 } } },
      { ...submit, job: { ...localJob, manifest: null } },
      { ...submit, job: { ...localJob, params: [] } },
      { ...completed, result: null },
      { ...completed, status: 'timed_out' },
      { ...completed, result: { ...completed.result, unknown: true } },
      { ...completed, result: { ...completed.result, run_result: { ...completed.result.run_result, unknown: true } } },
      { ...completed, result: { ...completed.result, artifacts: [{ ...completed.result.artifacts[0], unknown: true }] } },
      { ...roundtrip[3], result: completed.result },
    ]) expect(() => parseJobMessage(invalid)).toThrow();
  });

  it('canonical_hash_matches_across_languages', async () => {
    const expected: Record<string, string> = readFixture('manifest_hashes.json');
    const manifests = workflowManifests(workflowRoot);
    expect(manifests.map(([name]) => name).sort()).toEqual(Object.keys(expected).sort());
    for (const [name, value] of manifests) expect(await manifestContentHash(value), name).toBe(expected[name]);
    const edge = readFixture('canonical_edge.json');
    expect(await manifestContentHash(edge.value)).toBe(edge.hash);
  });

  it('manifest_binding_by_source', async () => {
    const { manifest, ...cloudJob } = localJob;
    expect(await parseJobEnvelope(localJob, 'local')).toEqual(localJob);
    expect(await parseJobEnvelope(cloudJob, 'cloud')).toEqual(cloudJob);
    await expect(parseJobEnvelope(cloudJob, 'local')).rejects.toMatchObject({ code: 'manifest_required' });
    await expect(parseJobEnvelope(localJob, 'cloud')).rejects.toMatchObject({ code: 'manifest_forbidden' });
    await expect(parseJobEnvelope({ ...localJob, manifest: { ...manifest, revision: 'changed' } }, 'local'))
      .rejects.toMatchObject({ code: 'manifest_mismatch' });
    await expect(parseJobEnvelope({ ...localJob, workflow_id: 'another/workflow' }, 'local'))
      .rejects.toMatchObject({ code: 'manifest_mismatch' });
    await expect(parseJobEnvelope({ ...cloudJob, workflow_hash: `sha256:${cloudJob.workflow_hash}` }, 'cloud'))
      .rejects.toMatchObject({ code: 'invalid_workflow_hash' });
  });

  it('job_too_large_refused', async () => {
    const job = { ...localJob, params: { query: '' } };
    const overhead = new TextEncoder().encode(JSON.stringify({ type: 'job_submit', job })).byteLength;
    const atLimit = { ...job, params: { query: 'x'.repeat(MAX_JOB_FRAME_BYTES - overhead) } };
    expect(await parseJobEnvelope(atLimit, 'local')).toEqual(atLimit);
    // A multi-byte suffix must be measured in bytes, with the submit framing included.
    const overLimit = { ...atLimit, params: { query: atLimit.params.query.slice(0, -1) + 'é' } };
    await expect(parseJobEnvelope(overLimit, 'local')).rejects.toMatchObject({ code: 'job_too_large' });
  });
});

it('knows a workflow that only reads by the same table as the helper', () => {
  for (const { side_effects, only_reads } of readFixture('only_reads.json')) {
    expect(onlyReads(side_effects), side_effects.join()).toBe(only_reads);
    expect(onlyReads(side_effects.map((name: string) => ({ class: name }))), side_effects.join()).toBe(only_reads);
  }
  for (const missing of [undefined, null, 'read_only', [null, 'read_only'], [{}]]) expect(onlyReads(missing)).toBe(false);
});
