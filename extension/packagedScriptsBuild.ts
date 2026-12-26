// Page scripts that ship inside the extension, for jobs from the server.
//
// LinkedIn and X forbid a page from evaluating a string, so a workflow script marked `use_cdp_eval`
// needs the debugger to run as a string. A server job may not attach the debugger. Chrome runs a
// function that is part of the extension in the page all the same, so the build turns the marked
// scripts of the workflows in `live-workflows.json` into functions, found by the hash of their text.
// A changed script needs a new extension: until then the server job is refused.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { onlyReads } from './src/fleet/contract';
import { buildScriptEvalBody } from './src/scriptingEvalBody';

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

function packaged(script: string, where: string): string {
  if (/\b__rzn\b/.test(script)) throw new Error(`${where}: the __rzn page helpers are not available to a packaged script`);
  return `async (args, params, wantsReturn, errorKey) => {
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

export function packagedScripts(): Plugin {
  return {
    name: 'rzn-packaged-scripts',
    resolveId: (id) => id === moduleId ? resolvedId : undefined,
    load(id) {
      if (id !== resolvedId) return;
      this.addWatchFile(listPath);
      const scripts = new Map<string, string>();
      for (const { path, manifest } of readWorkflows(liveWorkflowIds)) {
        this.addWatchFile(path);
        if (!onlyReads(manifest.side_effects)) continue;
        for (const step of manifest.steps) {
          const { script, use_cdp_eval } = step.action?.inputs ?? {};
          if (typeof script !== 'string' || use_cdp_eval !== true) continue;
          scripts.set(createHash('sha256').update(script).digest('hex'), packaged(script, `${manifest.id} ${step.id}`));
        }
      }
      return `export const packagedScripts = {${[...scripts].map(([hash, source]) => `"${hash}": ${source}`).join(',\n')}};`;
    },
  };
}
