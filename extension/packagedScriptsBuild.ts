// Page scripts that ship inside the extension, for jobs from the server.
//
// LinkedIn and X forbid a page from evaluating a string, so a workflow script marked `use_cdp_eval`
// needs the debugger to run as a string. A server job may not attach the debugger. Chrome runs a
// function that is part of the extension in the page all the same, so the build turns the marked
// scripts of the workflows in `live-workflows.json` into functions, found by the hash of their text.
// Each knows the workflows, steps, arguments and site it was packed for (`src/serverScript.ts`).
// A changed script needs a new extension: until then the server job is refused.
// The readers that save an open page are packed too (`saveReaders`): a save never uses the debugger.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { onlyReads } from './src/fleet/contract';
import { inPlace } from './src/saved/inPlace';
import { buildScriptEvalBody } from './src/scriptingEvalBody';
import { readPolicy } from './workTabPolicyBuild';

const moduleId = 'virtual:rzn-packaged-scripts';
const resolvedId = `\0${moduleId}`;
const workflows = fileURLToPath(new URL('../workflows/', import.meta.url));
const listPath = fileURLToPath(new URL('./live-workflows.json', import.meta.url));

export const liveWorkflowIds: string[] = JSON.parse(readFileSync(listPath, 'utf8'));

/** The manifests of `ids`, with their files. */
export function readWorkflows(ids: readonly string[]): { path: string; manifest: any }[] {
  return ids.map(id => {
    const directory = join(workflows, id.split('/')[0]);
    const found = readdirSync(directory).filter(name => name.endsWith('.json')).map(name => join(directory, name))
      .map(path => ({ path, manifest: JSON.parse(readFileSync(path, 'utf8')) })).filter(({ manifest }) => manifest.id === id);
    if (found.length !== 1) throw new Error(`live-workflows.json: ${id} has ${found.length} manifests`);
    return found[0];
  });
}

/**
 * The readers of the save button and the site switch (src/saved/read.ts), and the sites each is for.
 * `null`: any web page, for `web/page` alone. They are not in `packaged-scripts.json`: no server job may use them.
 */
export const saveReaders: Record<string, string[] | null> = {
  'web/page': null,
  'x/open': ['x.com', 'twitter.com'],
  'linkedin/open': ['linkedin.com'],
  'reddit/thread': ['reddit.com'],
};

/** Each reader as it runs in place, its scripts as functions. The manifest names a script by its step. */
function packedReaders(): { paths: string[]; source: string } {
  const readers = readWorkflows(Object.keys(saveReaders));
  const source = readers.map(({ manifest }) => {
    const sites = saveReaders[manifest.id];
    const allowed = sites ? `${JSON.stringify(sites)}.some(site => ('.' + location.hostname).endsWith('.' + site))` : 'true';
    const reader = inPlace(manifest);
    const scripts = reader.steps.filter((step: any) => step.action.inputs?.script !== undefined).map((step: any) => {
      const run = packaged(step.action.inputs.script, `${manifest.id} ${step.id}`, allowed, sites?.join(', ') ?? '');
      step.action.inputs.script = step.id;
      return `${JSON.stringify(step.id)}: ${run}`;
    });
    return `${JSON.stringify(manifest.id)}: { manifest: ${JSON.stringify(reader)}, scripts: {${scripts.join(',\n')}} }`;
  });
  return { paths: readers.map(({ path }) => path), source: source.join(',\n') };
}

function packaged(script: string, where: string, allowed: string, site: string): string {
  if (/\b__rzn\b/.test(script)) throw new Error(`${where}: the __rzn page helpers are not available to a packaged script`);
  return `async (args, params, wantsReturn, errorKey) => {
    if (!(${allowed})) {
      return { [errorKey]: { name: 'Error', message: 'This script is only for ' + ${JSON.stringify(site)} + '.' } };
    }
    const page = globalThis;
    const had = Object.prototype.hasOwnProperty.call(page, '__rzn_params');
    const before = page.__rzn_params;
    try {
      page.__rzn_params = params;
      const [arg0, arg1, arg2, arg3, arg4, arg5, arg6, arg7, arg8, arg9] = args;
      const value = await (async () => { ${buildScriptEvalBody(script)}
      })();
      return wantsReturn && value !== undefined ? value : null;
    } catch (error) {
      return { [errorKey]: { name: error?.name || 'Error', message: error?.message || String(error), stack: error?.stack } };
    } finally {
      if (had) page.__rzn_params = before;
      else delete page.__rzn_params;
    }
  }`;
}

/** One step a script is packed for. The list of them is public: `packaged-scripts.json` in every release. */
interface Use { step: string; args: (string | null)[]; workflow: string; params: string[] }

/** The scripts to pack from the live workflows `live`, by the hash of their text. */
function toPack(live: readonly any[]): Map<string, { script: string; steps: { where: string; system: string }[]; uses: Use[] }> {
  const scripts: ReturnType<typeof toPack> = new Map();
  for (const manifest of live) {
    if (!onlyReads(manifest.side_effects)) continue;
    // A run with `expect_account` starts with its site's whoami steps (crates/rzn_runner/src/expect_account.rs).
    const runs = manifest.id === `${manifest.system}/whoami`
      ? live.filter(other => other.system === manifest.system && other.params?.properties?.expect_account) : [];
    for (const step of manifest.steps) {
      const { script, use_cdp_eval, args = [] } = step.action?.inputs ?? {};
      if (typeof script !== 'string' || use_cdp_eval !== true) continue;
      const hash = createHash('sha256').update(script).digest('hex');
      const known = scripts.get(hash) ?? { script, steps: [], uses: [] };
      known.steps.push({ where: `${manifest.id} ${step.id}`, system: manifest.system });
      const use = { step: step.id, args: args.map((arg: unknown) => /\{\w+\}/.test(String(arg)) ? null : String(arg)) };
      known.uses.push({ ...use, workflow: manifest.id, params: Object.keys(manifest.params?.properties ?? {}) },
        ...runs.map(other => ({ ...use, workflow: other.id, params: [] })));
      scripts.set(hash, known);
    }
  }
  return scripts;
}

/** What `packaged-scripts.json` holds for these live workflows. */
export const packedUses = (live: readonly any[]): Map<string, Use[]> => new Map([...toPack(live)].map(([hash, { uses }]) => [hash, uses]));

export function packagedScripts(): Plugin {
  let building = false;
  return {
    name: 'rzn-packaged-scripts',
    configResolved(config) { building = config.command === 'build'; },
    resolveId: (id) => id === moduleId ? resolvedId : undefined,
    load(id) {
      if (id !== resolvedId) return;
      this.addWatchFile(listPath);
      const live = readWorkflows(liveWorkflowIds);
      for (const { path } of live) this.addWatchFile(path);
      const scripts = toPack(live.map(({ manifest }) => manifest));
      const packed = [...scripts].map(([hash, { script, steps, uses }]) => {
        const origins = steps.map(({ system }) => {
          const policy = join(workflows, system, 'policies', 'work-tab.json');
          this.addWatchFile(policy);
          return readPolicy(policy, false)!.site as string;
        });
        const elsewhere = origins.findIndex(origin => origin !== origins[0]);
        if (elsewhere > 0) throw new Error(`${steps[elsewhere].where}: the same script is packed for ${origins[0]}`);
        return `"${hash}": { origin: ${JSON.stringify(origins[0])}, uses: ${JSON.stringify(uses)}, run: ${packaged(script, steps[0].where, `location.origin === ${JSON.stringify(origins[0])}`, origins[0])} }`;
      });
      // The server reads this file from the release, to know which scripts a published workflow may use.
      // The unit tests load this module without a build, and there is nowhere to put a file.
      if (building) this.emitFile({type: 'asset', fileName: 'packaged-scripts.json', source: JSON.stringify(Object.fromEntries([...scripts].map(([hash, {uses}]) => [hash, uses])))});
      const readers = packedReaders();
      for (const path of readers.paths) this.addWatchFile(path);
      return `export const packagedScripts = {${packed.join(',\n')}};\nexport const saveReaders = {${readers.source}};`;
    },
  };
}
