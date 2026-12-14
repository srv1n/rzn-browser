import { afterEach, expect, it, vi } from 'vitest';
import { fixtureConsumer, fixtureOutput } from './fixtureHarness';
import { FakeFleet } from '../../tests/fixtures/fake-reddit-fleet';
import { createFleetClient } from '../fleet/client';
import { MemoryCatalogStorage, MemoryKeyValueStore } from '../fleet/catalog';
import { createJobRunner } from '../fleet/jobs';
import { REVIEWED_DIGEST } from '../../tests/fixtures/pinnedConsumer';

afterEach(() => vi.unstubAllGlobals());
it('runs the same pinned listing through WASM for both sources with browser steps stubbed', async ({ onTestFinished }) => {
  const net = globalThis.fetch;
  const server = new FakeFleet(false);
  const url = await server.listen();
  onTestFinished(() => { server.server.closeAllConnections(); server.server.close(); });
  const getDeviceToken = async () => 'fld_test';
  const steps: string[] = [], invocations: string[] = [];
  const consume = fixtureConsumer(steps, invocations);
  const job = {workflow_id: 'reddit/listing', workflow_hash: REVIEWED_DIGEST, params: {subreddit: 'NewParents', limit: 25}};
  const local = await consume({...job, job_id: 'local-1'}, 'local');
  expect(local.run_result, JSON.stringify(local)).toMatchObject({status:'succeeded', output: fixtureOutput});
  const fallback = vi.fn(async () => { throw new Error('unexpected fallback'); });
  const fleet = createJobRunner({
    session: new MemoryKeyValueStore(),
    serverUrl: async () => url,
    getDeviceToken,
    loadManifest: fallback,
    run: fallback,
    wholeJob: (assignment, deadline, cancelled) => consume(assignment, 'fleet', deadline, cancelled),
    fetch: net,
  });
  const client = createFleetClient({
    serverUrl: url, getDeviceToken, fetch: net, extensionVersion: 'fixture',
    alarms: { get: async () => undefined, clear: () => true, create: () => {} },
    catalog: new MemoryCatalogStorage(), kv: new MemoryKeyValueStore(),
    claimJobs: true, onAssignments: jobs => fleet.onAssignments(jobs),
  });
  server.queue.push({...job, job_id: 'remote-2', lane: 'mine', lease_expires_at_ms: Date.now()+60000});
  await client.start();
  await fleet.idle();
  expect(server.requests).toEqual(['/v1/fleet/poll', '/v1/fleet/jobs/remote-2/result']);
  expect(server.results).toEqual([{
    path: '/v1/fleet/jobs/remote-2/result', auth: 'Bearer fld_test',
    body: expect.objectContaining({
      job_id: 'remote-2', result_hash: local.result_hash, workflow_hash: REVIEWED_DIGEST,
      run_result: expect.objectContaining({run_id: 'remote-2', status: 'succeeded', output: fixtureOutput}),
    }),
  }]);
  expect(fallback).not.toHaveBeenCalled();
  expect(invocations).toEqual(['local-1', 'remote-2']);
  const sequence = ['navigate_to_url', 'wait_for_element', 'execute_javascript'];
  expect(steps).toEqual([...sequence, ...sequence]);
});
