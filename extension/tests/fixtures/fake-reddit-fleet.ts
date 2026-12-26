import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { liveWorkflowIds, readWorkflows } from '../../packagedScriptsBuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const listing = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../workflows/reddit/reddit-listing.json'), 'utf8'));
export const CHECK_IN_ALARM = 'rzn-fleet-check-in';

const row = (id: string) => `
  <div class="thing link" data-fullname="t3_${id}" data-author="parent_${id}" data-subreddit="NewParents"
       data-permalink="/r/NewParents/comments/${id}/post_${id}/" data-timestamp="1764720000000"
       data-score="42" data-comments-count="7" data-domain="self.NewParents"
       data-url="/r/NewParents/comments/${id}/post_${id}/">
    <a class="title" href="/r/NewParents/comments/${id}/post_${id}/">Post ${id}</a>
  </div>`;
export const LISTING_HTML = `<!doctype html><html><body data-rzn-fixture-guest><div id="siteTable">${row('aaa111')}${row('bbb222')}</div></body></html>`;

/** `manifest_content_hash`: sha256 of the JSON with object keys sorted. */
export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, canonical((value as any)[k])]));
  }
  return value;
}
const search = JSON.parse(fs.readFileSync(path.join(__dirname, 'timing/arxiv/arxiv-search.json'), 'utf8'));
export const SEARCH_HASH = createHash('sha256').update(JSON.stringify(canonical(search))).digest('hex');
// Its step does not only read, so the runner never runs it again: the job reports what the first cut-off said.
const cut = {
  schema_version: 'rzn.workflow_manifest', id: 'arxiv/cut', name: 'Page sent away mid-step', version: '1.0.0',
  system: 'arxiv', capability: 'arxiv.cut', runtime: { actor: 'supervisor' },
  params: { properties: { to: { kind: 'string', required: true } }, additional_params: false },
  side_effects: [{ class: 'browser_state' }],
  steps: [
    { id: 'open', timeout_ms: 15_000, action: { kind: 'navigate_to_url', inputs: { url: 'https://arxiv.org/cut', wait: 'domcontentloaded' }, side_effects: ['browser_state'] } },
    { id: 'act', timeout_ms: 15_000, action: { kind: 'execute_javascript', inputs: { return_value: true, args: ['{to}'],
      script: "setTimeout(() => { location.href = arg0; }, 500); await new Promise((r) => setTimeout(r, 10000)); return 'stayed';" }, side_effects: ['browser_state'] } },
  ],
  result: { output_selector: { step_id: 'act', path: '$.result' } },
};
export const CUT_HASH = createHash('sha256').update(JSON.stringify(canonical(cut))).digest('hex');
// Its page never answers, so the job is still running when the worker stops.
const write = {
  ...cut, id: 'arxiv/write', name: 'Writes', capability: 'arxiv.write', params: { properties: {}, additional_params: false },
  side_effects: [{ class: 'browser_state' }, { class: 'external_write' }],
  steps: [{ id: 'send', timeout_ms: 60_000, action: { kind: 'navigate_to_url', inputs: { url: 'https://arxiv.org/write', wait: 'domcontentloaded' }, side_effects: ['browser_state'] } }],
  result: { output_selector: { step_id: 'send', path: '$.result' } },
};
export const WRITE_HASH = createHash('sha256').update(JSON.stringify(canonical(write))).digest('hex');
export const LISTING_HASH = createHash('sha256').update(JSON.stringify(canonical(listing))).digest('hex');

/** The live catalog's manifests from this checkout (`live-workflows.json`), by workflow id. */
export const LIVE = Object.fromEntries(readWorkflows(liveWorkflowIds).map(({ manifest }) =>
  [manifest.id as string, { manifest, hash: createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex') }]));
/** Not live, and the one workflow that may open any site. */
export const ARTICLE = readWorkflows(['web/article']).map(({ manifest }) =>
  ({ manifest, hash: createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex') }))[0];
/** A revision of a live workflow: `edit` changes a copy of the manifest. */
function revision(id: string, edit: (manifest: any) => void) {
  const manifest = structuredClone(LIVE[id].manifest);
  edit(manifest);
  return { manifest, hash: createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex') };
}
const elsewhere = (manifest: any) => {
  manifest.steps[0].action.inputs.url = 'https://x.com/home';
  for (const effect of manifest.side_effects) effect.scopes = ['x.com'];
};
/** One step on an ordinary page that asks for the debugger. */
const withDebugger = (name: string, kind: string, inputs: object, target?: object) => revision('reddit/whoami', (manifest) => {
  manifest.id = `reddit/debugger_${name}`;
  delete manifest.result;
  manifest.steps = [
    { id: 'open', timeout_ms: 15_000, action: { kind: 'navigate_to_url', inputs: { url: 'https://old.reddit.com/' }, side_effects: ['browser_state'] } },
    { id: 'act', timeout_ms: 8_000, action: { kind, inputs, ...(target && { target }), side_effects: ['browser_state'] } },
  ];
});
/** Changed catalog revisions a server job must refuse: what they do, by name. */
export const REFUSED = {
  /** A script this extension has no copy of. */
  unpackaged: revision('linkedin/whoami', (manifest) => {
    for (const step of manifest.steps) if (step.action.inputs?.script) step.action.inputs.script += '\n// changed after this extension was built';
  }),
  /** The packed script, sent to another site. */
  moved: revision('linkedin/whoami', elsewhere),
  /** The packed script in a workflow it was not packed for. */
  borrowed: revision('linkedin/whoami', (manifest) => { manifest.id = 'linkedin/borrowed'; }),
  /** The packed script with arguments its workflow does not give it. */
  arguments: revision('linkedin/whoami', (manifest) => { manifest.steps[2].action.inputs.args = ['other']; }),
};
/** Every step kind that can ask for the debugger. */
export const DEBUGGER_STEPS = {
  capture: revision('x/profile_posts', (manifest) => { manifest.steps[0].action.inputs.backend = 'cdp'; }),
  click: withDebugger('click', 'click_element', { use_cdp: true }, { selector: 'a' }),
  type: withDebugger('type', 'type_text', { text: 'x', use_cdp: true }, { selector: 'a' }),
  key: withDebugger('key', 'press_key', { key: 'Enter' }),
  special_key: withDebugger('special_key', 'press_special_key', { key: 'Enter', use_cdp: true }),
  screenshot: withDebugger('screenshot', 'take_screenshot', { full_page: true }),
  upload: withDebugger('upload', 'upload_file', { file_path: '/tmp/none.txt' }, { selector: 'input' }),
  script: withDebugger('script', 'execute_javascript', { script: 'return 1;', execution_backend: 'cdp' }),
};
const listed = Object.values(LIVE).filter(({ manifest }) => manifest.id !== 'reddit/listing');
/** Only a job names the refused revisions: the catalog's own list never does, so nothing else runs them. */
const others = [...listed, ARTICLE, ...Object.values(REFUSED), ...Object.values(DEBUGGER_STEPS)];

type Post = { path: string; auth: string | undefined; body: any };

/** The fake fleet: hands out queued jobs on check-in and records every result. */
export class FakeFleet {
  /** `tokens`: the devices it knows. */
  constructor(private readonly syncCatalog = true, private readonly tokens = ['fld_test']) {}
  /** The path and device of every request, e.g. `/v1/fleet/poll fld_test`. */
  seen: string[] = [];
  requests: string[] = [];
  queue: any[] = [];
  polls: any[] = [];
  results: Post[] = [];
  /** Runs once, between the next check-in and its answer. */
  duringPoll?: () => Promise<unknown>;
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', async () => {
      const url = new URL(req.url || '/', 'http://fleet');
      this.requests.push(url.pathname);
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const token = (req.headers.authorization ?? '').replace('Bearer ', '');
      this.seen.push(`${url.pathname} ${token}`);
      if (!this.tokens.includes(token)) return reply(401, { error: { code: 'unauthorized', message: 'bad token' } });
      if (url.pathname === '/v1/fleet/poll') {
        const body = JSON.parse(raw);
        this.polls.push(body);
        const during = this.duringPoll;
        this.duringPoll = undefined;
        await during?.();
        const jobs = body.max_jobs > 0 ? this.queue.splice(0, 1) : [];
        return reply(200, { device_status: 'active', jobs, catalog_changed: this.syncCatalog && body.catalog_hash !== 'cat1' });
      }
      if (url.pathname === '/v1/fleet/catalog') {
        return reply(200, { catalog_hash: 'cat1', workflows: [{ workflow_id: 'reddit/listing', content_hash: LISTING_HASH, status: 'active', system: 'reddit' }, {workflow_id: search.id, content_hash: SEARCH_HASH, status: 'active', system: search.system }, { workflow_id: cut.id, content_hash: CUT_HASH, status: 'active', system: cut.system },
          { workflow_id: write.id, content_hash: WRITE_HASH, status: 'active', system: write.system },
          ...listed.map(({ manifest, hash }) => ({ workflow_id: manifest.id, content_hash: hash, status: 'active', system: manifest.system }))] });
      }
      if (url.pathname === '/v1/fleet/workflows/' + encodeURIComponent(search.id) + '/' + SEARCH_HASH) {
        return reply(200, {workflow_id: search.id, content_hash: SEARCH_HASH, manifest: search});
      }
      if (url.pathname === `/v1/fleet/workflows/arxiv%2Fcut/${CUT_HASH}`) return reply(200, { workflow_id: cut.id, content_hash: CUT_HASH, manifest: cut });
      if (url.pathname === `/v1/fleet/workflows/arxiv%2Fwrite/${WRITE_HASH}`) return reply(200, { workflow_id: write.id, content_hash: WRITE_HASH, manifest: write });
      if (url.pathname === `/v1/fleet/workflows/reddit%2Flisting/${LISTING_HASH}`) {
        return reply(200, { workflow_id: 'reddit/listing', content_hash: LISTING_HASH, manifest: listing });
      }
      const live = others.find(({ manifest, hash }) => url.pathname === `/v1/fleet/workflows/${encodeURIComponent(manifest.id)}/${hash}`);
      if (live) return reply(200, { workflow_id: live.manifest.id, content_hash: live.hash, manifest: live.manifest });
      const m = /^\/v1\/fleet\/jobs\/([^/]+)\/result$/.exec(url.pathname);
      if (m && req.method === 'POST') {
        this.results.push({ path: url.pathname, auth: req.headers.authorization, body: JSON.parse(raw) });
        return reply(200, { ok: true, job_status: 'stored' });
      }
      reply(404, { error: { code: 'not_found', message: url.pathname } });
    });
  });
  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return this.url;
  }
  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as any).port}`;
  }
}

// Every listing page says how it stopped and whose session produced it (b4f3aae); the fixture
// page is the last one and names no signed-in user.
export const listingGolden = {
  type: 'rzn.items/v2', listing: 'feed', next_cursor: null, stop_reason: 'exhausted', account: { context: 'unknown' },
  items: ['aaa111', 'bbb222'].map(id => {
    const url = `https://www.reddit.com/r/NewParents/comments/${id}/post_${id}/`;
    return {
      type: 'rzn.item/v2', key: 'reddit:thread:' + id, kind: 'thread', url, title: 'Post ' + id,
      author: { id: 'parent_' + id, name: 'u/parent_' + id, url: `https://www.reddit.com/user/parent_${id}/` },
      published_at: '2025-12-03T00:00:00+00:00',
      published_in: { id: 'NewParents', name: 'r/NewParents', url: 'https://www.reddit.com/r/NewParents/' },
      fields: { domain: 'self.NewParents', link: url, is_self: true, over_18: false },
      counts: { score: 42, comments: 7 },
    };
  }),
};
