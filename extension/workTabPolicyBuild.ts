import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

const moduleId = 'virtual:rzn-work-tab-policies';
const resolvedId = `\0${moduleId}`;
const workflows = fileURLToPath(new URL('../workflows/', import.meta.url));

export function readPolicy(path: string, optional: boolean): Record<string, unknown> | undefined {
  let json: string;
  try {
    json = readFileSync(path, 'utf8');
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const policy: unknown = JSON.parse(json);
    if (policy && typeof policy === 'object' && !Array.isArray(policy) && 'site' in policy && typeof policy.site === 'string') {
      const url = new URL(policy.site);
      if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin === policy.site) return policy as Record<string, unknown>;
    }
  } catch (error) {
    throw new Error(`Invalid work-tab policy at ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  throw new Error(`Work-tab policy at ${path} requires a canonical HTTP(S) origin as its site`);
}

export function workTabPolicyRegistry(): Plugin {
  return {
    name: 'rzn-work-tab-policy-registry',
    resolveId: (id) => id === moduleId ? resolvedId : undefined,
    load(id) {
      if (id !== resolvedId) return;

      const policies: Record<string, Record<string, unknown>> = Object.create(null);
      const systems = readdirSync(workflows, { withFileTypes: true }).filter(entry =>
        entry.isDirectory() && /^[a-z0-9_-]+$/.test(entry.name),
      ).map(entry => entry.name).sort();
      for (const system of systems) {
        const path = join(workflows, system, 'policies', 'work-tab.json');
        const policy = readPolicy(path, true);
        if (!policy) continue;
        this.addWatchFile(path);
        policies[system] = policy;
      }

      // Compatibility data for the pinned demo. System overrides above use
      // the generic file name and never select this workflow-specific preset.
      const legacyPath = join(workflows, 'reddit', 'policies', 'listing-work-tab.json');
      const listing = readPolicy(legacyPath, false);
      this.addWatchFile(legacyPath);
      const data = (value: unknown) => `JSON.parse(${JSON.stringify(JSON.stringify(value))})`;
      return `export const workTabPolicies = ${data(policies)};\nexport const listingWorkTabPolicy = ${data(listing)};`;
    },
  };
}
