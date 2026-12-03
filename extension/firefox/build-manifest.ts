// BFL-T-0055 spike: the Firefox manifest is manifest.base.json plus manifest.firefox.json, then
// the Chrome-only keys removed. Kept out of scripts/build-ext.ts so the Chrome build is untouched.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildManifest, buildMetadataForTarget } from '../../scripts/build-ext';

/** Chrome-only keys Firefox rejects or warns about. */
const DROP_KEYS = ['key', 'version_name'];
/** No `debugger` API in Firefox (MDN Chrome_incompatibilities). */
const DROP_PERMISSIONS = ['debugger'];

export async function firefoxManifest(extensionDir: string): Promise<Record<string, any>> {
  const read = async (name: string) => JSON.parse(await fs.readFile(path.join(extensionDir, 'src', name), 'utf8'));
  const manifest = buildManifest(await read('manifest.base.json'), await read('manifest.firefox.json'));
  for (const key of DROP_KEYS) delete manifest[key];
  // Firefox has no background service worker: the overlay's `scripts` runs as an event page.
  delete manifest.background.service_worker;
  manifest.permissions = manifest.permissions.filter((p: string) => !DROP_PERMISSIONS.includes(p));
  // The sign-in return address comes from identity.getRedirectURL() in Firefox.
  if (!manifest.permissions.includes('identity')) manifest.permissions.push('identity');
  return manifest;
}

if (import.meta.main) {
  const [extensionDir, outDir, signature] = process.argv.slice(2);
  const manifest = await firefoxManifest(path.resolve(extensionDir));
  await fs.writeFile(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const meta = { ...buildMetadataForTarget('chrome', signature), extension_target: 'firefox', browser_family: 'gecko',
    extension_id: manifest.browser_specific_settings.gecko.id, extension_origin: null };
  await fs.writeFile(path.join(outDir, 'rzn-build.json'), JSON.stringify(meta, null, 2));
}
