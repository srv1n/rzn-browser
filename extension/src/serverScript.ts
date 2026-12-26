import { packagedScripts, type PackagedScript } from 'virtual:rzn-packaged-scripts';
import { sha256Hex } from './fleet/release_verify';

/**
 * How a script step of a server job, or of an account check, runs. This is the only place that decides.
 *
 * Undefined: as the catalog's text, in the exact document the job's tab was checked for, on the job's
 * own site. Where the page forbids text (`needsDebugger`: the workflow's own CDP flag), the extension's
 * own copy: only for the workflow it was built from, with the arguments that workflow gives it. The
 * copy itself refuses any other site. Anything else is refused.
 */
export async function serverScript(step: any, workflowId: string | undefined, needsDebugger: boolean): Promise<PackagedScript | undefined> {
  if (!needsDebugger) return undefined;
  const hash = await sha256Hex(new TextEncoder().encode(String(step.script ?? '')));
  const copy = Object.prototype.hasOwnProperty.call(packagedScripts, hash) ? packagedScripts[hash] : undefined;
  if (!copy) throw new Error('A managed read cannot attach the debugger, and this extension has no copy of the script. Update the RZN extension.');
  const args: unknown[] = step.args ?? [];
  const params: Record<string, unknown> = step.params ?? {};
  const allowed = copy.uses.some(use => use.workflow === workflowId
    && Array.isArray(args) && args.length === use.args.length
    && use.args.every((literal, i) => typeof args[i] === 'string' && (literal === null || args[i] === literal))
    && Object.entries(params).every(([name, value]) => use.params.includes(name) && typeof value === 'string'));
  if (!allowed) throw new Error('This extension has a copy of the script, but not for this workflow and these arguments.');
  return copy.run;
}
