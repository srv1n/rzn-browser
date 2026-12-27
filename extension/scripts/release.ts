// `make release-extension`: publish the Chrome build for the join page and the updater
// (open-pool spec sections 4.4 and 5.2).
//
//   bun scripts/release.ts check-clean  first: refuses a tree with changes under
//                                       RELEASE_SOURCE_PATHS (what goes into the zip), so a release is
//                                       always a commit; its id goes into latest.json as `commit`
//   bun scripts/release.ts ensure-key   once before the build: the release key exists and matches
//                                       the public key compiled into the extension
//   bun scripts/release.ts publish      after `make build-ext`: lay out, zip, sign, upload
//
// Output in <repo>/dist/release/: `rzn-extension/` (the laid-out folder), `rzn-extension.zip`
// (manifest.json at the zip root) and `latest.json`. DRY_RUN=1 stops there and uploads nothing, and
// allows a dirty tree (with a warning).
//
// Upload, to <bucket>/<prefix>/ through the Cloudflare CLI (`cf`, R2), in this order:
//   files/v/<version>/<path> for every file, then rzn-extension.zip, then latest.json last,
// so a reader never sees a list whose files are missing. A version already present is refused.
//
// The signed form of latest.json is documented in src/fleet/release_verify.ts.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packedUses } from '../packagedScriptsBuild';
import { canonicalReleaseJson, type ReleaseFile, type ReleaseList } from '../src/fleet/release_verify';

const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_DIR = path.resolve(EXT_DIR, '..');
export const BUILD_DIR = path.join(EXT_DIR, 'dist/chrome');
export const OUT_DIR = path.join(REPO_DIR, 'dist/release');
export const PRIVATE_KEY_PATH =
  process.env.RZN_RELEASE_KEY || path.join(REPO_DIR, '.secrets/extension-release/ed25519.private.pem');
export const PUBLIC_KEY_MODULE = path.join(EXT_DIR, 'src/fleet/release_key.ts');

const BUCKET = process.env.RZN_RELEASE_BUCKET || 'rznfiles';
const PREFIX = (process.env.RZN_RELEASE_PREFIX || 'extension').replace(/^\/+|\/+$/g, '');
const PUBLIC_BASE = (process.env.RZN_RELEASE_PUBLIC_BASE || 'https://files.rzn.ai/extension').replace(/\/+$/, '');

// ---------- layout (spec 5.2; the BFL-T-0050 spike may change it, so it stays this one function) ----------

/**
 * Copy `srcDir` into `outDir` with `manifest.json` alone at the root and every other file under
 * `v/<version>/`. Paths in the manifest, and root-absolute `src=`/`href=`/`url()` references in
 * HTML and CSS, are rewritten to point into `v/<version>/`. File names the JS hands to Chrome
 * (executeScript files, getURL) go through `src/assetPath.ts`, which reads the same prefix from
 * the manifest's service worker path at run time.
 */
export function layoutRelease(srcDir: string, outDir: string, version: string): void {
  const prefix = `v/${version}/`;
  const at = (p: string) => (p.startsWith(prefix) ? p : prefix + p.replace(/^\/+/, ''));
  const atAll = (v: any): any =>
    typeof v === 'string' ? at(v) : Array.isArray(v) ? v.map(atAll) : v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, atAll(x)])) : v;

  fs.rmSync(outDir, { recursive: true, force: true });
  for (const rel of listFiles(srcDir)) {
    if (rel === 'manifest.json') continue;
    const dest = path.join(outDir, prefix, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (/\.(html|css)$/.test(rel)) {
      const text = fs.readFileSync(path.join(srcDir, rel), 'utf8')
        .replace(/\b(src|href)=(["'])\/(?!\/)/g, `$1=$2/${prefix}`)
        .replace(/url\(\s*(["']?)\/(?!\/)/g, `url($1/${prefix}`);
      fs.writeFileSync(dest, text);
    } else {
      fs.copyFileSync(path.join(srcDir, rel), dest);
    }
  }

  const m = JSON.parse(fs.readFileSync(path.join(srcDir, 'manifest.json'), 'utf8'));
  if (m.background?.service_worker) m.background.service_worker = at(m.background.service_worker);
  for (const cs of m.content_scripts || []) {
    if (cs.js) cs.js = atAll(cs.js);
    if (cs.css) cs.css = atAll(cs.css);
  }
  if (m.icons) m.icons = atAll(m.icons);
  for (const key of ['action', 'browser_action']) {
    if (m[key]?.default_icon) m[key].default_icon = atAll(m[key].default_icon);
    if (m[key]?.default_popup) m[key].default_popup = at(m[key].default_popup);
  }
  if (m.options_page) m.options_page = at(m.options_page);
  if (m.options_ui?.page) m.options_ui.page = at(m.options_ui.page);
  if (m.devtools_page) m.devtools_page = at(m.devtools_page);
  if (m.side_panel?.default_path) m.side_panel.default_path = at(m.side_panel.default_path);
  if (m.chrome_url_overrides) m.chrome_url_overrides = atAll(m.chrome_url_overrides);
  if (m.sandbox?.pages) m.sandbox.pages = atAll(m.sandbox.pages);
  for (const w of m.web_accessible_resources || []) if (w.resources) w.resources = atAll(w.resources);
  for (const r of m.declarative_net_request?.rule_resources || []) if (r.path) r.path = at(r.path);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(m, null, 2));
}

// ---------- file list and signature ----------

export function listFiles(dir: string, base = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.name === '.DS_Store') continue;
    if (entry.isDirectory()) out.push(...listFiles(dir, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

export function fileList(dir: string): ReleaseFile[] {
  return listFiles(dir).map((rel) => {
    const bytes = fs.readFileSync(path.join(dir, rel));
    return { path: rel, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  });
}

export function signReleaseList(version: string, files: ReleaseFile[], privateKeyPem: string): ReleaseList {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const data = Buffer.from(canonicalReleaseJson(version, sorted), 'utf8');
  const signature = crypto.sign(null, data, crypto.createPrivateKey(privateKeyPem)).toString('base64');
  return { version, files: sorted, signature };
}

/** Raw 32-byte Ed25519 public key, standard base64. */
export function publicKeyB64(privateKeyPem: string): string {
  const jwk = crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem)).export({ format: 'jwk' });
  return Buffer.from(jwk.x as string, 'base64url').toString('base64');
}

// ---------- clean tree ----------

/**
 * The paths whose content ends up in the release (git pathspecs): with the extension and the runner, the
 * workflow files whose scripts the build packs (`packagedScriptsBuild.ts`), the whoami workflows compiled
 * into the runner and the work-tab policies. `scripts/auto_release_extension.sh` watches the same list.
 */
export const RELEASE_SOURCE_PATHS = [
  'extension', 'crates/rzn_runner', ':(glob)workflows/*/policies/*.json',
  'workflows/linkedin/linkedin_open.json', 'workflows/linkedin/linkedin_posts.json', 'workflows/linkedin/linkedin_whoami.json',
  'workflows/reddit/reddit-whoami.json', 'workflows/x/x_whoami.json',
  // The readers that save an open page.
  'workflows/web/web_page.json', 'workflows/x/x_open.json', 'workflows/reddit/reddit-thread.json',
];

/** Changed or untracked (not ignored) files under the release source paths, from `git status --porcelain`. */
export function dirtyPaths(cwd = REPO_DIR): string[] {
  const r = Bun.spawnSync(['git', 'status', '--porcelain', '--untracked-files=all', '--', ...RELEASE_SOURCE_PATHS], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`git status failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString().split('\n').filter(Boolean).map((line) => line.slice(3));
}

export function headCommit(cwd = REPO_DIR): string {
  const r = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`git rev-parse failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString().trim();
}

/**
 * `packaged-scripts.json` is public, so every value in it must come from a workflow committed at HEAD.
 * An untracked or locally changed one, or no git at all, refuses the release. A plain build does not ask.
 */
export function assertPackedFromCommit(file: string, cwd = REPO_DIR): void {
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`packaged-scripts.json cannot be checked, git ${args[0]} failed: ${(r.stderr || String(r.error)).trim()}`);
    return r.stdout;
  };
  const live: string[] = JSON.parse(git('show', 'HEAD:extension/live-workflows.json'));
  const committed = git('ls-tree', '-r', '--name-only', 'HEAD', '--', 'workflows').split('\n')
    .filter((name) => /^workflows\/[^/]+\/[^/]+\.json$/.test(name) && live.some((id) => name.split('/')[1] === id.split('/')[0]))
    .map((name) => JSON.parse(git('show', `HEAD:${name}`)));
  const expected = Object.fromEntries(packedUses(live.flatMap((id) => committed.filter((manifest) => manifest.id === id))));
  const built = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const hash of new Set([...Object.keys(built), ...Object.keys(expected)])) {
    if (JSON.stringify(built[hash]) === JSON.stringify(expected[hash])) continue;
    const uses = (built[hash] ?? expected[hash]) as { workflow?: string; step?: string }[];
    throw new Error(`packaged-scripts.json: script ${hash.slice(0, 12)} (${uses.map((use) => `${use.workflow} ${use.step}`).join(', ')}) is not as in the workflows committed at HEAD`);
  }
}

function checkClean(): void {
  const dirty = dirtyPaths();
  if (dirty.length === 0) return;
  const shown = dirty.slice(0, 20).join('\n  ') + (dirty.length > 20 ? `\n  ... ${dirty.length - 20} more` : '');
  if (process.env.DRY_RUN === '1') {
    console.warn(`release-extension: DRY_RUN with uncommitted changes:\n  ${shown}`);
    return;
  }
  throw new Error(`uncommitted changes under ${RELEASE_SOURCE_PATHS.join(', ')}; commit them first:\n  ${shown}`);
}

// ---------- commands ----------

function compiledPublicKey(): string | null {
  if (!fs.existsSync(PUBLIC_KEY_MODULE)) return null;
  return fs.readFileSync(PUBLIC_KEY_MODULE, 'utf8').match(/RELEASE_PUBLIC_KEY_B64 = '([^']+)'/)?.[1] ?? null;
}

function ensureKey(): void {
  const compiled = compiledPublicKey();
  if (!fs.existsSync(PRIVATE_KEY_PATH)) {
    if (compiled) {
      throw new Error(`release key missing at ${PRIVATE_KEY_PATH}, but src/fleet/release_key.ts holds a public key; ` +
        'restore the key (installed extensions only accept lists signed by it) or remove release_key.ts to rotate');
    }
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.mkdirSync(path.dirname(PRIVATE_KEY_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(PRIVATE_KEY_PATH, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
    console.log(`generated release key at ${PRIVATE_KEY_PATH}`);
  }
  const pub = publicKeyB64(fs.readFileSync(PRIVATE_KEY_PATH, 'utf8'));
  if (compiled === pub) return;
  if (compiled) throw new Error('src/fleet/release_key.ts does not match the release key; refusing to release');
  fs.writeFileSync(PUBLIC_KEY_MODULE,
    '// Generated by scripts/release.ts. Ed25519 public key (raw, base64) that signs latest.json.\n' +
    `export const RELEASE_PUBLIC_KEY_B64 = '${pub}';\n`);
  console.log(`wrote ${path.relative(REPO_DIR, PUBLIC_KEY_MODULE)}`);
}

const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript', '.json': 'application/json', '.html': 'text/html', '.css': 'text/css',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.woff2': 'font/woff2',
  '.txt': 'text/plain', '.zip': 'application/zip',
};

/**
 * The Content-Type an object is uploaded with. A version's files are fetched by the updater and
 * checked against their sha256, never shown, so their HTML goes up as bytes: Cloudflare in front of
 * the bucket injects its analytics beacon into `text/html` answers to browsers, which broke every
 * self-update (dashboard.html "does not match the list after writing", 3 Dec 2026).
 */
export function contentTypeFor(key: string): string {
  const ext = path.extname(key);
  if (key.startsWith('files/') && ext === '.html') return 'application/octet-stream';
  return CONTENT_TYPES[ext] || 'application/octet-stream';
}

// `cf r2 objects put` cannot set Cache-Control; files.rzn.ai answers `public, max-age=300` for every object.
function put(key: string, file: string): void {
  const r = Bun.spawnSync(['cf', 'r2', 'objects', 'put', `${PREFIX}/${key}`, '--bucket-name', BUCKET, '--file', file,
    '--content-type', contentTypeFor(key)], { cwd: os.tmpdir(), stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`upload of ${key} failed: ${(r.stderr.toString() + r.stdout.toString()).slice(-500)}`);
  console.log(`  put ${PREFIX}/${key}`);
}

async function publish(): Promise<void> {
  const dryRun = process.env.DRY_RUN === '1';
  const version = JSON.parse(fs.readFileSync(path.join(BUILD_DIR, 'manifest.json'), 'utf8')).version;
  if (!/^\d+(\.\d+){0,3}$/.test(version)) throw new Error(`bad manifest version ${version}`);
  const pem = fs.readFileSync(PRIVATE_KEY_PATH, 'utf8');
  if (publicKeyB64(pem) !== compiledPublicKey()) throw new Error('release key does not match src/fleet/release_key.ts');
  checkClean(); // again after the build: a build that rewrites a tracked file is not the commit
  const commit = headCommit();
  assertPackedFromCommit(path.join(BUILD_DIR, 'packaged-scripts.json'));

  if (!dryRun) {
    const probe = await fetch(`${PUBLIC_BASE}/files/v/${version}/manifest.json?probe=${Date.now()}`, { method: 'HEAD' });
    if (probe.ok) throw new Error(`version ${version} is already released; rebuild for a new version`);
    if (probe.status !== 404) throw new Error(`cannot check ${PUBLIC_BASE} for version ${version}: HTTP ${probe.status}`);
  }

  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  const folder = path.join(OUT_DIR, 'rzn-extension');
  layoutRelease(BUILD_DIR, folder, version);
  const zipPath = path.join(OUT_DIR, 'rzn-extension.zip');
  const z = Bun.spawnSync(['zip', '-q', '-X', '-r', zipPath, '.'], { cwd: folder, stderr: 'pipe' });
  if (z.exitCode !== 0) throw new Error(`zip failed: ${z.stderr.toString()}`);
  // `commit` sits outside the signed fields: it names the source, it does not vouch for the files.
  const list = { ...signReleaseList(version, fileList(folder), pem), commit };
  const latestPath = path.join(OUT_DIR, 'latest.json');
  fs.writeFileSync(latestPath, JSON.stringify(list, null, 2) + '\n');
  console.log(`release ${version} (commit ${commit.slice(0, 12)}): ${list.files.length} files in ${path.relative(REPO_DIR, OUT_DIR)}`);
  if (dryRun) {
    console.log('DRY_RUN=1: nothing uploaded');
    return;
  }

  for (const f of list.files) put(`files/v/${version}/${f.path}`, path.join(folder, f.path));
  put('rzn-extension.zip', zipPath);
  put('latest.json', latestPath);
  console.log(`published ${PUBLIC_BASE}/latest.json`);
}

if (import.meta.main) {
  const cmd = process.argv[2];
  try {
    if (cmd === 'check-clean') checkClean();
    else if (cmd === 'ensure-key') ensureKey();
    else if (cmd === 'publish') await publish();
    else throw new Error('usage: bun scripts/release.ts check-clean|ensure-key|publish');
  } catch (error: any) {
    console.error(`release-extension: ${error?.message || error}`);
    process.exit(1);
  }
}
