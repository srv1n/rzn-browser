import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { JobContractError, parseJobEnvelope } from '../src/fleet/jobContract';
import { manifestContentHash } from '../src/fleet/manifestHash';
import initRunner, { runWorkflow } from '../src/runner/pkg/rzn_runner.js';
import { browserBundle } from './fixtures/browserBundle';
import {
  attachmentContents, builtInRoot, dailyCases, loadCatalog, prompt, repo, startDailySite, uploadContents,
  userRoot, type CatalogEntry, type DailyCase,
} from './fixtures/dailySet';
import { startNativeJobs, type CliOutcome } from './fixtures/nativeJobs';

test.skip(process.env.RZN_E2E_PARITY !== '1', 'run using make test-parity');

type Stack = Awaited<ReturnType<typeof startNativeJobs>>;
type Site = Awaited<ReturnType<typeof startDailySite>>;
type Row = { id: string; source: CatalogEntry['source']; status: 'validated' | 'unsupported'; reason?: string };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

let builtIns: Promise<CatalogEntry[]> | undefined;
let userManifests: Promise<CatalogEntry[]> | undefined;
const builtInCatalog = () => builtIns ??= loadCatalog(builtInRoot, 'built_in');
const userCatalog = () => userManifests ??= loadCatalog(userRoot, 'user');

async function inspect(stack: Stack, entry: CatalogEntry): Promise<Row> {
  const identity = { id: entry.id, source: entry.source };
  const unsupported = (reason: string): Row => ({ ...identity, status: 'unsupported', reason });
  if (!entry.value) return unsupported('File could not be read or parsed');
  const loaded = await stack.command(['workflow', 'show', entry.file, '--json'], { timeoutMs: 10_000 });
  if (loaded.code !== 0 || loaded.signal) return unsupported('Candidate CLI could not load the manifest');
  let digest: string;
  try {
    const value: unknown = JSON.parse(loaded.stdout);
    digest = await manifestContentHash(value);
    if (digest !== await manifestContentHash(entry.value)) return unsupported('Candidate CLI loaded different content');
    if (!/^[a-f0-9]{64}$/.test(digest)) return unsupported('Candidate manifest hash was invalid');
  } catch {
    return unsupported('Candidate manifest could not be hashed');
  }

  const validated = await stack.command(['workflow', 'validate', entry.file, '--json'], { timeoutMs: 10_000 });
  if (validated.code !== 0 || validated.signal) {
    // Report schema field names only. CLI validation messages can include source strings and full local paths.
    try {
      const fields = new Set<string>((JSON.parse(validated.stdout).issues ?? [])
        .filter((issue: { level: string; field: string }) => issue.level === 'error' &&
          /^(?:steps|schema_version|id|name|version|system|capability|runtime|params|side_effects|result)(?:\[\d+\]|\.(?:action|kind|inputs|options|timeout_ms|target|side_effects|id))*$/.test(issue.field))
        .map((issue: { field: string }) => issue.field));
      if (fields.size) return unsupported('Candidate validation rejected: ' + Array.from(fields).sort().join(', '));
    } catch { /* Candidate did not write a validation report. */ }
    return unsupported('Candidate rejected manifest contract or runtime linkage');
  }

  const params: Record<string, string> = {};
  for (const [key, def] of Object.entries(entry.value.params?.properties ?? {})) {
    if (!def.required || def.default !== undefined) continue;
    // Both inventories currently require only string parameters. Fail visibly on an unfamiliar schema.
    if (def.kind !== 'string') return unsupported('The offline loader needs an example for this required parameter kind');
    params[key] = def.enum_values?.[0] ?? 'x'.repeat(Math.max(1, def.min_length ?? 1));
  }
  let transportCalls = 0;
  try {
    const job = await parseJobEnvelope({ job_id: 'offline-inventory', workflow_id: entry.id,
      workflow_hash: digest, params, options: {}, manifest: entry.value }, 'local');
    // The released WASM validates/substitutes the manifest before checking cancellation.
    // Pre-cancel to stop before browser.session_open. No catalog action can execute in this check.
    const result = await runWorkflow(job.manifest, job.params, { isCancelled: () => true }, () => {
      transportCalls++;
      throw Error('Inventory validation must never use the browser transport');
    }, () => {});
    if (transportCalls || result.status !== 'cancelled' || result.workflow_id !== entry.id) {
      return unsupported('Candidate WASM did not reach the dry-run cancellation boundary');
    }
  } catch (error) {
    if (error instanceof JobContractError) return unsupported('Candidate rejected the job envelope: ' + error.code);
    const stage = error instanceof Error && error.message.startsWith('Invalid workflow manifest')
      ? 'manifest validation' : 'parameter substitution or runtime validation';
    return unsupported('Candidate WASM rejected ' + stage);
  }
  return { ...identity, status: 'validated' };
}

test('catalog_inventory: candidate loads, hashes and validates built-in and user manifests', async ({}, testInfo) => {
  test.setTimeout(180_000);
  const catalog = [...await builtInCatalog(), ...await userCatalog()];
  await initRunner({ module_or_path: new Uint8Array(await fs.readFile(path.join(browserBundle, 'runner/rzn_runner_bg.wasm'))) });
  const stack = await startNativeJobs();
  const rows: Row[] = [];
  try {
    for (const entry of catalog) rows.push(await inspect(stack, entry));
  } finally {
    await stack.close();
  }
  const columns = ['| Workflow id | Source | Status | Reason |', '| --- | --- | --- | --- |'];
  for (const row of rows) columns.push(`| ${row.id.replaceAll('|', '\\|')} | ${row.source} | ${row.status} | ${row.reason ?? ''} |`);
  const report = testInfo.outputPath('catalog-inventory.md');
  await fs.writeFile(report, columns.join('\n') + '\n');
  await testInfo.attach('catalog-inventory.md', { path: report, contentType: 'text/markdown' });
  expect(rows.filter(row => row.source === 'built_in')).toHaveLength(119);
  expect(rows.filter(row => row.source === 'user')).toHaveLength(32);
  expect(rows.filter(row => row.status === 'unsupported')).toEqual([]);
});

function resultFromCli(response: CliOutcome, item: DailyCase, side: string): Record<string, any> {
  const label = `${side} ${item.id}`;
  // The caller may print an artifact location after the RunResult.
  expect(response.signal, label + ' exited on a signal').toBeNull();
  if (response.code !== 0) {
    const code = response.stderr.match(/^RZN_ERROR_CODE=([a-zA-Z0-9_-]+)$/m)?.[1] ?? 'none';
    // Only the stable error code is safe to report for user workflows.
    throw Error(label + ' CLI exited ' + response.code + ' (error code: ' + code + ')' +
      (item.source === 'user' ? '' : '\n' + response.stderr.slice(-4000)));
  }
  const start = response.stdout.lastIndexOf('\n{\n');
  const end = response.stdout.indexOf('\n}', start);
  expect(start, label + ' emitted a pretty JSON RunResult').toBeGreaterThanOrEqual(0);
  expect(end, label + ' emitted a complete RunResult').toBeGreaterThan(start);
  const result = JSON.parse(response.stdout.slice(start + 1, end + 2));
  // Assert scalar properties so a user workflow's original contents cannot appear in a diff.
  expect(result.version, label + ' result contract').toBe('rzn.run_result');
  expect(result.workflow_id, label + ' unchanged manifest id').toBe(item.id);
  expect(result.status, label + ' workflow status').toBe('succeeded');
  expect(result.output != null, label + ' produced business output').toBe(true);
  return result;
}

async function attachBorrowedTab(stack: Stack, item: DailyCase, args: string[]) {
  const url = 'https://' + item.host + item.sessionPath;
  const page = await stack.context.newPage();
  await page.goto(url);
  const tabs = await stack.worker.evaluate(async url => (await chrome.tabs.query({}))
    .filter(tab => tab.url === url).map(tab => tab.id), url);
  expect(tabs).toHaveLength(1);
  args.push('--tab-ref', `rzn://browser/${stack.target.browser_instance_id}/tab/${tabs[0]}`);
}

async function fileBelow(root: string, file: string) {
  const actualRoot = await fs.realpath(root);
  const actualFile = await fs.realpath(file);
  const rel = path.relative(actualRoot, actualFile);
  expect(rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel),
    'artifact remains inside the disposable fixture').toBe(true);
  return fs.readFile(actualFile);
}

async function fileDigests(root: string): Promise<Record<string, string>> {
  const output: Record<string, string> = {};
  async function visit(dir: string) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) output[path.relative(root, file)] = hash(await fileBelow(root, file));
      else throw Error('Download directory must contain only regular files and directories');
    }
  }
  await visit(root);
  return output;
}

async function runCase(stack: Stack, site: Site, item: DailyCase, entry: CatalogEntry, side: string) {
  const params = { ...item.params };
  if (item.variant === 'upload') {
    const file = path.join(stack.dir, 'fixture-upload.txt');
    await fs.writeFile(file, uploadContents);
    params.attachment_file_paths = JSON.stringify([file]);
  }
  const args = ['run', entry.file, '--app-base', stack.appBase, '--browser-instance', stack.target.browser_instance_id,
    '--snapshot', 'none', ...Object.entries(params).flatMap(([key, value]) => ['--param', key + '=' + value])];
  if (item.sessionPath) await attachBorrowedTab(stack, item, args);
  const outputFile = path.join(stack.dir, 'requested.png');
  const downloadDir = path.join(stack.dir, 'downloads');
  if (item.artifact === 'screenshot') args.push('--output-file', outputFile);
  if (item.artifact === 'download') args.push('--download-dir', downloadDir);

  site.reset();
  const result = resultFromCli(await stack.command(args, { timeoutMs: 150_000 }), item, side);
  expect(site.requests.includes(item.visitedPath), side + ' reached the expected offline page or API').toBe(true);
  if (item.variant) {
    expect(site.submissions, side + ' form POST count, prompt, and uploaded bytes').toEqual([{
      message: prompt,
      filename: item.variant === 'upload' ? 'fixture-upload.txt' : null,
      contents: item.variant === 'upload' ? uploadContents : null,
    }]);
    expect(result.output.result.submitted_message_id, side + ' verified the submitted user turn').toBe('user-fixture');
  } else {
    expect(site.submissions).toHaveLength(0);
  }

  let files: Record<string, string> = {};
  if (item.artifact === 'download') {
    const manifest = JSON.parse(await fs.readFile(path.join(downloadDir, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ downloaded: 1, skipped: 0, items: [{ kind: 'attachment' }] });
    expect(await fileBelow(downloadDir, path.resolve(downloadDir, manifest.items[0].path))).toEqual(Buffer.from(attachmentContents));
    files = await fileDigests(downloadDir);
  }
  if (item.artifact === 'screenshot') {
    const shots = result.output?.artifacts?.screenshots;
    expect(shots).toHaveLength(1);
    const artifactPath = shots[0].path;
    const png = await fileBelow(stack.dir, artifactPath);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    // Only isolated loopback fixtures are captured here. Preserve both sides
    // beyond profile teardown so a byte mismatch can be diagnosed.
    await test.info().attach(side + '-' + png.readUInt32BE(16) + 'x' + png.readUInt32BE(20) + '.png',
      { body: png, contentType: 'image/png' });
    const copy = await fileBelow(stack.dir, outputFile);
    expect(hash(copy)).toBe(hash(png));
    files = { 'screenshot.png': hash(png), 'requested.png': hash(copy) };
    // Names in these two fields point to the run's own scratch directory.
    shots[0].path = '<screenshot>';
    for (const artifact of result.artifacts ?? []) {
      if (artifact.kind === 'screenshot' && artifact.uri === artifactPath) artifact.uri = '<screenshot>';
    }
  }
  // These are execution metadata in the envelope. Domain IDs and dates inside
  // the workflow output remain in the comparison.
  delete result.run_id;
  delete result.debug;
  // A root selector can return the browser's operation envelope. Verify
  // transport identity before normalising only its per-profile values.
  const envelope = result.output;
  if (envelope?.success === true && envelope.browser_instance_id && envelope.bridge_id) {
    expect(envelope.browser_instance_id === stack.target.browser_instance_id).toBe(true);
    expect(envelope.bridge_id === stack.target.bridge_id).toBe(true);
    for (const prefix of ['', 'current_']) {
      const id = envelope[prefix + 'tab_id'];
      if (id === undefined) continue;
      expect(Number.isInteger(id)).toBe(true);
      const reference = prefix + 'tab_ref';
      if (reference in envelope) {
        expect(envelope[reference] === 'rzn://browser/' + stack.target.browser_instance_id + '/tab/' + id).toBe(true);
        envelope[reference] = '<tab-ref>';
      }
      envelope[prefix + 'tab_id'] = '<tab>';
    }
    envelope.browser_instance_id = '<instance>';
    envelope.bridge_id = '<bridge>';
    if (typeof envelope.tab_lifecycle?.updated_at_ms === 'number') envelope.tab_lifecycle.updated_at_ms = 0;
  }
  const resultHash = await manifestContentHash(result);
  return { resultHash, files };
}

for (const item of dailyCases) {
  const label = [item.id, item.variant].filter(Boolean).join(' ');
  test('daily_parity: ' + label, async ({}, testInfo) => {
    test.setTimeout(380_000);
    const row: {
      id: string; variant?: string; status: string;
      baseline?: Awaited<ReturnType<typeof runCase>>; candidate?: Awaited<ReturnType<typeof runCase>>;
    } = { id: item.id, variant: item.variant, status: 'fixture setup failed' };
    let site: Site | undefined;
    try {
      const baselinePath = process.env.RZN_BASE_BROWSER_BIN;
      expect(!!baselinePath, 'RZN_BASE_BROWSER_BIN must point to the independently built 0d2fb52 CLI').toBe(true);
      const binary = await fs.realpath(baselinePath!);
      const bundle = process.env.RZN_BASE_EXTENSION ?? path.resolve(path.dirname(binary), '../../extension/dist/chrome');
      const current = await fs.realpath(process.env.RZN_BROWSER_BIN ?? path.join(repo, 'target/debug/rzn-browser'));
      expect(binary, 'baseline executable must be a separate CLI').not.toBe(current);
      expect(hash(await fs.readFile(binary)), 'a copy of the candidate CLI cannot be used as the baseline')
        .not.toBe(hash(await fs.readFile(current)));
      const available = item.source === 'user' ? await userCatalog() : await builtInCatalog();
      const entries = available.filter(entry => entry.id === item.id && entry.value);
      expect(entries.length, 'the original manifest must exist once: ' + item.id).toBe(1);
      const entry = entries[0];
      const manifestBytes = hash(await fs.readFile(entry.file));
      site = await startDailySite(item);

      row.status = 'baseline failed';
      const base = await startNativeJobs({ binary, bundle, nativeHost: path.join(path.dirname(binary), 'rzn-native-host'),
        loopbackHttps: site.loopbackHttps });
      row.baseline = await runCase(base, site, item, entry, 'baseline').finally(() => base.close());
      expect(hash(await fs.readFile(entry.file)), 'baseline ran the original manifest').toBe(manifestBytes);

      row.status = 'candidate failed';
      const stack = await startNativeJobs({ loopbackHttps: site.loopbackHttps });
      row.candidate = await runCase(stack, site, item, entry, 'candidate').finally(() => stack.close());
      expect(hash(await fs.readFile(entry.file)), 'candidate ran the same original manifest').toBe(manifestBytes);

      row.status = 'parity mismatch';
      expect(row.candidate, 'canonical RunResult and artifact bytes match the baseline').toEqual(row.baseline);
      row.status = 'match';
    } finally {
      try { await site?.close(); } finally {
        const report = testInfo.outputPath('daily-parity.json');
        await fs.writeFile(report, JSON.stringify(row, null, 2) + '\n');
        await testInfo.attach('daily-parity.json', { path: report, contentType: 'application/json' });
      }
    }
  });
}
