import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { liveWorkflowIds, packedUses, readWorkflows } from '../packagedScriptsBuild';
import { assertPackedFromCommit, contentTypeFor, fileList, layoutRelease, publicKeyB64, RELEASE_SOURCE_PATHS, signReleaseList } from './release';
import { sha256Hex, verifyReleaseList, type ReleaseList } from '../src/fleet/release_verify';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-release-test-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function write(root: string, rel: string, body: string) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

const VERSION = '2026.1203.1.2';
const src = path.join(tmp, 'build');
write(src, 'manifest.json', JSON.stringify({
  manifest_version: 3, name: 'RZN', version: VERSION,
  icons: { 16: 'icons/a.png' },
  background: { service_worker: 'background.js' },
  content_scripts: [{ matches: ['<all_urls>'], js: ['contentScript.js'] }],
  action: { default_popup: 'popup.html', default_icon: { 16: 'icons/a.png' } },
}));
write(src, 'background.js', 'self.x = 1;');
write(src, 'contentScript.js', 'void 0;');
write(src, 'icons/a.png', 'png');
write(src, 'popup.html', '<script src="/assets/p.js"></script><link href="/assets/p.css"><a href="//cdn.example">');
write(src, 'assets/p.css', '@font-face{src:url(/fonts/f.woff2)}');
write(src, 'assets/p.js', 'console.log(1)');

const out = path.join(tmp, 'rzn-extension');
layoutRelease(src, out, VERSION);
const { privateKey } = crypto.generateKeyPairSync('ed25519');
const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
const pub = publicKeyB64(pem);
const list = signReleaseList(VERSION, fileList(out), pem);
const p = `v/${VERSION}/`;

describe('release layout', () => {
  it('puts only manifest.json at the root and rewrites its paths', () => {
    expect(fs.readdirSync(out).sort()).toEqual(['manifest.json', 'v']);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
    expect(m.background.service_worker).toBe(`${p}background.js`);
    expect(m.content_scripts[0].js).toEqual([`${p}contentScript.js`]);
    expect(m.icons['16']).toBe(`${p}icons/a.png`);
    expect(m.action.default_popup).toBe(`${p}popup.html`);
    expect(m.action.default_icon['16']).toBe(`${p}icons/a.png`);
    for (const ref of [m.background.service_worker, m.action.default_popup, m.icons['16']]) {
      expect(fs.existsSync(path.join(out, ref))).toBe(true);
    }
  });

  it('rewrites root-absolute references in HTML and CSS only', () => {
    const html = fs.readFileSync(path.join(out, p, 'popup.html'), 'utf8');
    expect(html).toContain(`src="/${p}assets/p.js"`);
    expect(html).toContain(`href="/${p}assets/p.css"`);
    expect(html).toContain('href="//cdn.example"');
    expect(fs.readFileSync(path.join(out, p, 'assets/p.css'), 'utf8')).toContain(`url(/${p}fonts/f.woff2)`);
  });
});

describe('latest.json', () => {
  it('lists every file with a matching sha256 and size, and the signature verifies', async () => {
    expect(list.files.map((f) => f.path)).toEqual([...list.files.map((f) => f.path)].sort());
    expect(list.files).toHaveLength(7);
    for (const f of list.files) {
      const bytes = fs.readFileSync(path.join(out, f.path));
      expect(f.bytes).toBe(bytes.length);
      expect(f.sha256).toBe(await sha256Hex(bytes));
    }
    expect(await verifyReleaseList(list, pub)).toBe(true);
    // Survives a JSON round trip with different key order, as the updater will read it.
    const reordered = JSON.parse(JSON.stringify({ signature: list.signature, files: list.files.map((f) => ({ bytes: f.bytes, sha256: f.sha256, path: f.path })), version: list.version }));
    expect(await verifyReleaseList(reordered, pub)).toBe(true);
  });

  it('a tampered file no longer matches its listed hash', async () => {
    const target = list.files.find((f) => f.path.endsWith('background.js'))!;
    fs.writeFileSync(path.join(out, target.path), 'self.x = 2;');
    expect(await sha256Hex(fs.readFileSync(path.join(out, target.path)))).not.toBe(target.sha256);
  });

  it('fails on a changed list, version, signature or key', async () => {
    const changed: ReleaseList = { ...list, files: list.files.map((f, i) => (i === 0 ? { ...f, sha256: '0'.repeat(64) } : f)) };
    expect(await verifyReleaseList(changed, pub)).toBe(false);
    expect(await verifyReleaseList({ ...list, version: '9.9.9' }, pub)).toBe(false);
    const sig = Buffer.from(list.signature, 'base64');
    sig[0] ^= 1;
    expect(await verifyReleaseList({ ...list, signature: sig.toString('base64') }, pub)).toBe(false);
    const other = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
    expect(await verifyReleaseList(list, publicKeyB64(other))).toBe(false);
    expect(await verifyReleaseList({ ...list, signature: 'not base64!' }, pub)).toBe(false);
  });
});

describe('upload types', () => {
  it('uploads a version\'s HTML as bytes, so nothing in front of the bucket rewrites it', () => {
    expect(contentTypeFor('files/v/1.2.3/v/1.2.3/dashboard.html')).toBe('application/octet-stream');
    expect(contentTypeFor('files/v/1.2.3/v/1.2.3/background.js')).toBe('text/javascript');
    expect(contentTypeFor('files/v/1.2.3/manifest.json')).toBe('application/json');
    expect(contentTypeFor('rzn-extension.zip')).toBe('application/zip');
    expect(contentTypeFor('latest.json')).toBe('application/json');
  });
});

describe('what starts a release', () => {
  const script = fs.readFileSync(new URL('../../scripts/auto_release_extension.sh', import.meta.url), 'utf8');
  const watched = [.../^paths=\(\n([\s\S]*?)^\)/m.exec(script)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

  it('the release job watches the paths of the release', () => {
    expect(watched).toEqual(RELEASE_SOURCE_PATHS);
    expect(script).toContain('diff --quiet "$released" "$target" -- "${paths[@]}"');
  });

  it('a changed packed workflow or tab policy starts one, another workflow does not', () => {
    const packed = readWorkflows(liveWorkflowIds).filter(({ manifest }) =>
      manifest.id.endsWith('/whoami') || manifest.steps.some((step: any) => step.action.inputs?.use_cdp_eval));
    const files = [...packed.map((w) => w.path.slice(w.path.indexOf('workflows/'))), 'workflows/x/policies/work-tab.json'];
    expect(files.length).toBeGreaterThan(4);
    const repo = path.join(tmp, 'watched');
    const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args], { cwd: repo, encoding: 'utf8' });
    fs.mkdirSync(repo);
    git('init', '-q');
    const changes = (file: string) => {
      write(repo, file, String(Math.random()));
      git('add', '.');
      expect(git('commit', '-qm', 'c').status).toBe(0);
      return git('diff', '--quiet', 'HEAD~1', 'HEAD', '--', ...watched).status === 1;
    };
    write(repo, 'README', 'x');
    git('add', '.');
    git('commit', '-qm', 'first');
    for (const file of files) expect(changes(file), file).toBe(true);
    expect(changes('workflows/reddit/reddit-listing.json')).toBe(false);
  });
});

describe('packaged-scripts.json', () => {
  const repo = path.join(tmp, 'repo');
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args], { cwd: repo, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  const here = (rel: string) => fs.readFileSync(new URL('../../' + rel, import.meta.url), 'utf8');
  const live = readWorkflows(liveWorkflowIds).map(({ path: file }) => file.slice(file.lastIndexOf('/workflows/') + 1));
  const list = () => JSON.parse(JSON.stringify(Object.fromEntries(packedUses(readWorkflows(liveWorkflowIds).map(({ manifest }) => manifest)))));
  const check = (built: unknown, cwd = repo) => {
    write(tmp, 'packaged-scripts.json', JSON.stringify(built));
    assertPackedFromCommit(path.join(tmp, 'packaged-scripts.json'), cwd);
  };
  const files = ['extension/live-workflows.json', ...live];
  for (const file of files) write(repo, file, here(file));

  it('is refused by a release where there is no git', () => {
    expect(() => check(list())).toThrow(/git/);
  });

  it('is accepted when every value comes from a committed workflow, whatever is edited since', () => {
    const untracked = 'workflows/linkedin/linkedin_posts.json';
    git('init', '-q');
    git('add', ...files.filter((file) => file !== untracked));
    git('commit', '-qm', 'without one');
    expect(() => check(list()), 'an untracked manifest').toThrow(/linkedin\/posts/);
    git('add', untracked);
    expect(() => check(list()), 'staged is not committed').toThrow(/linkedin\/posts/);
    git('commit', '-qm', 'with it');
    check(list());
    write(repo, untracked, '{}');
    check(list());
  });

  it('is refused when a value is in no committed workflow', () => {
    const [hash] = Object.keys(list());
    for (const edit of [
      (all: any) => { all[hash][0].args = ['private']; },
      (all: any) => { all[hash][0].params = ['private']; },
      (all: any) => { all[hash][0].step = 'private'; },
      (all: any) => { all[hash][0].workflow = 'linkedin/private'; },
      (all: any) => { all[hash][0].note = 'private'; },
      (all: any) => { all['0'.repeat(64)] = all[hash]; },
      (all: any) => { delete all[hash]; },
    ]) {
      const all = list();
      edit(all);
      expect(() => check(all), String(edit)).toThrow(/packaged-scripts\.json/);
    }
  });
});
