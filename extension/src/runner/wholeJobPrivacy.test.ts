import { projectWholeJobResult } from '../../tests/fixtures/pinnedConsumer';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryKeyValueStore } from '../fleet/catalog';
import { createJobRunner, PENDING_RESULTS_KEY } from '../fleet/jobs';
import { fixtureConsumer, fixtureOutput } from './fixtureHarness';
import { REVIEWED_DIGEST } from '../../tests/fixtures/pinnedConsumer';

afterEach(() => vi.unstubAllGlobals());

const job = {job_id: 'paired-result', workflow_id: 'reddit/listing', workflow_hash: REVIEWED_DIGEST,
  params: {subreddit: 'NewParents'}};
const lease = (now: number) => ({...job, lane: 'mine' as const, lease_expires_at_ms: now + 10_000});
const unexpected = async () => { throw new Error('unexpected fallback'); };

it('project_only_granted_fields: both transports receive only reviewed fields from the WASM result', async () => {
  const pageText = 'unrelated-page-sentinel-2944';
  const fakeCredential = 'nested-credential-sentinel-9829';
  const raw = {...fixtureOutput, raw_response: pageText, files: [fakeCredential], items: [{
    ...fixtureOutput.items[0],
    private: fakeCredential,
    fields: {is_self: true, raw_response: pageText, link: 'https://fixture.invalid/post'},
    author: {id: 'fixture', credentials: {access_token: fakeCredential}},
    counts: {score: 4, private_file: fakeCredential},
  }]};
  const expected = {...fixtureOutput, items: [{
    ...fixtureOutput.items[0], fields: {is_self: true, link: 'https://fixture.invalid/post'},
    author: {id: 'fixture'}, counts: {score: 4},
  }]};
  const consume = fixtureConsumer([], [], raw);
  const fetch = vi.fn(async () => new Response(null, {status: 200}));
  const fleet = createJobRunner({
    session: new MemoryKeyValueStore(), serverUrl: async () => 'http://127.0.0.1:1',
    getDeviceToken: async () => fakeCredential, loadManifest: unexpected, run: unexpected,
    wholeJob: (assignment, deadline, cancelled) => consume(assignment, 'fleet', deadline, cancelled), fetch,
  });
  const local = await consume({...job, job_id: 'local-only'}, 'local');
  expect(local.run_result).toEqual({version: 'rzn.run_result', run_id: 'local-only', workflow_id: job.workflow_id,
    status: 'succeeded', output: expected});
  expect(fetch).not.toHaveBeenCalled();
  await fleet.onAssignments([lease(Date.now())]);
  await fleet.idle();
  expect(fetch).toHaveBeenCalledOnce();
  const [url, request] = (fetch.mock.calls as unknown as Array<[string, RequestInit]>)[0];
  expect(url).toBe('http://127.0.0.1:1/v1/fleet/jobs/paired-result/result');
  expect(new Headers(request.headers).get('authorization')).toBe(`Bearer ${fakeCredential}`);
  expect(JSON.parse(String(request.body))).toMatchObject({
    job_id: job.job_id, result_hash: local.result_hash, workflow_hash: REVIEWED_DIGEST,
    run_result: {...local.run_result, run_id: job.job_id},
  });
  expect(request.body).not.toContain(pageText);
  expect(request.body).not.toContain(fakeCredential);
});

it('retention_and_revoke: a held payload expires at its lease or stays unavailable after device replacement', async () => {
  let now = Date.now();
  const consume = fixtureConsumer();
  const session = new MemoryKeyValueStore();
  const fetch = vi.fn(async () => new Response(null, {status: 503}));
  let token = 'first-device';
  const onDelivery = vi.fn();
  const makeRunner = () => createJobRunner({
    session, serverUrl: async () => 'http://127.0.0.1:1', getDeviceToken: async () => token,
    loadManifest: unexpected, run: unexpected, now: () => now, onDelivery, fetch,
    wholeJob: (assignment, deadline, cancelled) => consume(assignment, 'fleet', deadline, cancelled),
  });
  async function hold(id: string) {
    const runner = makeRunner();
    await runner.onAssignments([{...lease(now), job_id: id}]);
    await runner.idle();
    expect(onDelivery).toHaveBeenLastCalledWith(expect.objectContaining({job_id: id}), 'delivery_pending');
    const held = JSON.stringify(await session.get(PENDING_RESULTS_KEY));
    expect(held).toContain('Post aaa111');
    expect(held).not.toContain(token);
  }
  await hold('expiry');
  now += 10_000;
  fetch.mockClear();
  await makeRunner().recover();
  expect(onDelivery).toHaveBeenLastCalledWith(expect.objectContaining({job_id: 'expiry'}), 'delivery_expired');
  expect(fetch).not.toHaveBeenCalled();
  expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});

  await hold('revocation');
  token = 'unrelated-device';
  fetch.mockClear();
  await makeRunner().recover();
  expect(onDelivery).toHaveBeenLastCalledWith(expect.objectContaining({job_id: 'revocation'}), 'delivery_revoked');
  expect(fetch).not.toHaveBeenCalled();
  expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
});

it('rejects malformed rows instead of reporting a successful partial listing', () => {
  const output = {...fixtureOutput, items: [...fixtureOutput.items, {key: 'bad'}]};
  expect(projectWholeJobResult({status: 'succeeded', output} as any, 'fixture')).toMatchObject({
    status: 'failed', error: {code: 'invalid_listing_output'},
  });
});
