import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import listing from '../../../workflows/reddit/reddit-listing.json';
import arxiv from '../../tests/fixtures/timing/arxiv/arxiv-search.json';
import appStore from '../../tests/fixtures/timing/appstore/app-details.json';
import { MemoryCatalogStorage, MemoryKeyValueStore } from '../fleet/catalog';
import { createFleetClient } from '../fleet/client';
import { manifestContentHash, type JobEnvelope, type JsonObject, type JsonValue } from '../fleet/contract';
import { createJobRunner, loadJobManifest } from '../fleet/jobs';
import { brokerStepFunction, runWithStep, RUNNER_WASM_PATH, type RunnerEvent } from './index';
import { resolveWholeJob, runWholeJob, type ResolvedWholeJob } from './jobConsumer';

interface Fixture {
  manifest: JsonObject;
  params: JsonObject;
  href: string;
  golden: JsonValue;
  commands: string[];
}

const fixtures: Fixture[] = [
  {
    manifest: listing,
    params: { subreddit: 'NewParents' },
    href: 'https://old.reddit.com/r/NewParents/top/?t=all&limit=25&after=',
    golden: {
      type: 'rzn.items/v2', listing: 'feed', next_cursor: null,
      items: [{ type: 'rzn.item/v2', key: 'reddit:thread:aaa111', kind: 'thread', title: 'Post aaa111', url: 'https://old.reddit.com/r/NewParents/comments/aaa111/' }],
    },
    commands: ['navigate_to_url', 'wait_for_element', 'execute_javascript'],
  },
  {
    manifest: arxiv,
    params: { search_query: 'FixtureQuery' },
    href: 'https://arxiv.org/search/?searchtype=all&query=FixtureQuery',
    golden: [{ title: 'Fixture paper', authors: ['Fixture Author'], paper_url: 'https://arxiv.org/abs/1234.5678' }],
    commands: ['navigate_to_url', 'probe_readiness', 'extract_structured_data'],
  },
  {
    manifest: appStore,
    params: { app_id: '123' },
    href: 'https://apps.apple.com/us/app/id123',
    golden: [{ title: 'First review', body: 'Fixture text A' }, { title: 'Second review', body: 'Fixture text B' }],
    commands: [
      'navigate_to_url', 'wait_for_element', 'wait_for_element', 'wait_for_element',
      'probe_scroll', 'probe_scroll', 'probe_scroll', 'extract_structured_data', 'extract_structured_data', 'extract_structured_data',
    ],
  },
];

const networkFetch = globalThis.fetch;

beforeEach(() => {
  const bytes = readFileSync(new URL('./pkg/rzn_runner_bg.wasm', import.meta.url));
  vi.stubGlobal('chrome', { runtime: { getManifest: () => ({}), getURL: (name: string) => name } });
  vi.stubGlobal('fetch', async (name: string) => {
    if (name !== RUNNER_WASM_PATH) throw new Error(`Unexpected asset request: ${name}`);
    return new Response(bytes, { headers: { 'content-type': 'application/wasm' } });
  });
});

afterEach(() => vi.unstubAllGlobals());

async function makeJob(fixture: Fixture, prefix: string): Promise<JobEnvelope> {
  return {
    job_id: `${prefix}-${fixture.manifest.system}`, workflow_id: String(fixture.manifest.id),
    workflow_hash: await manifestContentHash(fixture.manifest), params: fixture.params, options: {}, manifest: fixture.manifest,
  };
}

async function runFixture(fixture: Fixture, resolved: ResolvedWholeJob) {
  const events: RunnerEvent[] = [];
  const commands: string[] = [];
  const session = `session-${resolved.job.job_id}`;
  const browserOrigin = resolved.source === 'local' ? 'local' : 'fleet';
  let calls = 0;
  let opens = 0;
  let closes = 0;
  let scrollProbes = 0;
  const success = (result: JsonValue = true) => ({ success: true, result });

  const step = brokerStepFunction(async (message, sessionId) => {
    const { cmd, payload } = message;
    if (cmd === 'session_open') {
      opens++;
      expect(payload).toMatchObject({ origin: browserOrigin, job_id: resolved.job.job_id, site: fixture.manifest.system });
      return success({ session_id: session });
    }
    expect(sessionId).toBe(session);
    if (cmd === 'session_close') {
      closes++;
      return success();
    }
    if (cmd !== 'execute_step') throw new Error(`Unexpected command: ${cmd}`);
    const step = payload.step;
    commands.push(step.type);
    switch (step.type) {
      case 'navigate_to_url':
        expect(step.url).toBe(fixture.href);
        return success();
      case 'wait_for_element':
        return success();
      case 'execute_javascript':
        expect(fixture.manifest.id).toBe('reddit/listing');
        return success(fixture.golden);
      case 'probe_readiness':
        expect(step.readiness).toMatchObject({ route_path: '/search/', context_value: 'FixtureQuery' });
        return success({ state: 'ready', document_token: 'arxiv-fixture', href: fixture.href });
      case 'probe_scroll': {
        scrollProbes++;
        expect(step.move ?? null).toBe(scrollProbes === 2 ? 'down' : null);
        if (scrollProbes > 1) expect(step.expected_document).toBe('appstore-fixture');
        const end = scrollProbes === 3;
        return success({
          keys: end ? ['review-a', 'review-b'] : ['review-a'], end, document_token: 'appstore-fixture',
          href: fixture.href, height: 1900,
        });
      }
      case 'extract_structured_data':
        if (step.item_selector === 'main') return success([{ app_title: 'Fixture app' }]);
        if (step.item_selector.startsWith('#product_media_phone_')) return success([{ alt: 'Fixture screenshot' }]);
        return success(fixture.golden);
      default:
        throw new Error(`Unexpected browser step: ${step.type}`);
    }
  });

  const result = await runWholeJob(resolved, {
    step,
    onEvent: (event) => { events.push(event); },
    // Count the entry point and call the real runner; browser operations alone are faked.
    run: (...args) => { calls++; return runWithStep(...args); },
  });
  expect(result.run_result, JSON.stringify(result.run_result)).toMatchObject({
    version: 'rzn.run_result', run_id: resolved.job.job_id, workflow_id: fixture.manifest.id, status: 'succeeded',
  });
  expect(result.run_result.output).toEqual(fixture.golden);
  expect(result.workflow_hash).toBe(resolved.job.workflow_hash);
  expect(result.result_hash).toBe(await manifestContentHash(result.run_result));
  expect([calls, opens, closes]).toEqual([1, 1, 1]);
  expect(commands).toEqual(fixture.commands);
  expect(events.filter(event => event.type === 'result')).toHaveLength(1);
  if (scrollProbes) expect(events).toContainEqual(expect.objectContaining({
    type: 'step_response', step_type: 'infinite_scroll',
    response: { success: true, result: expect.objectContaining({ stop_reason: 'end', scrolls_performed: 1, distinct_items_seen: 2 }) },
  }));
  return result;
}

it('any_workflow_local_job: packaged WASM returns the three golden outputs', async () => {
  for (const fixture of fixtures) {
    const resolved = await resolveWholeJob(await makeJob(fixture, 'local'), { source: 'local', paired: true });
    await runFixture(fixture, resolved);
  }
}, 20_000);

it('any_workflow_cloud_job: fake fleet resolves exact revisions and receives the WASM results', async ({ onTestFinished }) => {
  const jobs = await Promise.all(fixtures.map(async fixture => {
    const { manifest, options, ...job } = await makeJob(fixture, 'cloud');
    return { fixture, job: { ...job, lane: 'mine', lease_expires_at_ms: Date.now() + 60_000, execution_deadline_seconds: 30 } };
  }));
  const queue = jobs.map(({ job }) => job);
  const paths: string[] = [];
  const delivered: { job_id: string; workflow_hash: string; result_hash: string; run_result: { status: string; output: JsonValue } }[] = [];
  const lookupPath = (id: string, hash: string) => `/v1/fleet/workflows/${encodeURIComponent(id)}/${hash}`;
  const server = createServer((request, response) => {
    const path = request.url ?? '';
    paths.push(path);
    const reply = (status: number, result: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result));
    };
    if (request.headers.authorization !== 'Bearer fld_wasm_fixture') return reply(401, {});
    if (request.method === 'POST' && (path === '/v1/fleet/poll' || /^\/v1\/fleet\/jobs\/[^/]+\/result$/.test(path))) {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        if (path === '/v1/fleet/poll') {
          const { max_jobs } = JSON.parse(body);
          return reply(200, { device_status: 'active', jobs: max_jobs > 0 ? queue.splice(0, 1) : [] });
        }
        delivered.push(JSON.parse(body));
        return reply(200, { ok: true, job_status: 'stored' });
      });
      return;
    }
    const found = jobs.find(({ job }) => path === lookupPath(job.workflow_id, job.workflow_hash));
    return found ? reply(200, {
      workflow_id: found.job.workflow_id, content_hash: found.job.workflow_hash, manifest: found.fixture.manifest,
    }) : reply(404, {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const getDeviceToken = async () => 'fld_wasm_fixture';
  const catalog = new MemoryCatalogStorage();
  const noFallback = async (): Promise<never> => { throw new Error('Legacy runner executed'); };
  const failures: unknown[] = [];
  const fleet = createJobRunner({
    session: new MemoryKeyValueStore(), serverUrl: async () => serverUrl, getDeviceToken,
    fetch: networkFetch, loadManifest: noFallback, run: noFallback,
    async wholeJob(assignment, deadlineMs, isCancelled) {
      try {
        const matched = jobs.find(({ job }) => job.job_id === assignment.job_id);
        if (!matched) throw new Error('Unknown assignment');
        const { job_id, workflow_id, workflow_hash, params, lane, lease_expires_at_ms } = assignment;
        const resolved = await resolveWholeJob({
          job_id, workflow_id, workflow_hash, params, options: { deadline_ms: Date.now() + deadlineMs },
        }, { source: 'cloud', lane, leaseExpiresAtMs: lease_expires_at_ms, isCancelled }, {
          loadManifest: (id, hash) => loadJobManifest(catalog, client.fetchManifest, id, hash),
        });
        const result = await runFixture(matched.fixture, resolved);
        return { ...result, run_result: { ...result.run_result } };
      } catch (error) {
        failures.push(error);
        throw error;
      }
    },
  });
  const client = createFleetClient({
    serverUrl, getDeviceToken, fetch: networkFetch, extensionVersion: 'wasm-fixture', catalog,
    kv: new MemoryKeyValueStore(), alarms: { get: async () => ({}), clear: () => true, create: () => {} },
    claimJobs: true, onAssignments: (assigned, recipient) => fleet.onAssignments(assigned, recipient),
  });
  for (const _ of jobs) {
    expect((await client.checkIn()).status).toBe('online');
    await fleet.idle();
  }
  if (failures.length) throw failures[0];
  expect(paths).toEqual(jobs.flatMap(({ job }) => [
    '/v1/fleet/poll', lookupPath(job.workflow_id, job.workflow_hash), `/v1/fleet/jobs/${job.job_id}/result`,
  ]));
  expect(delivered).toHaveLength(jobs.length);
  for (const [index, { fixture, job }] of jobs.entries()) {
    const result = delivered[index];
    expect(result).toMatchObject({ job_id: job.job_id, workflow_hash: job.workflow_hash, run_result: { status: 'succeeded' } });
    expect(result.run_result.output).toEqual(fixture.golden);
    expect(result.result_hash).toBe(await manifestContentHash(result.run_result));
  }
}, 20_000);
