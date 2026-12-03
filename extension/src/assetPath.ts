// Where the extension's own files live. A dev build is flat (`background.js`, `contentScript.js`,
// `dashboard.html` at the root); a release puts every file but `manifest.json` under `v/<version>/`
// (backend docs/plans/browser-fleet/open-pool.md section 5.2). The prefix is the directory of the
// manifest's `background.service_worker`, so the same code runs in both layouts.
//
// Route every root-relative file name the code hands to Chrome through `assetPath`:
// `scripting.executeScript({ files })`, `registerContentScripts`, `chrome.runtime.getURL`,
// notification icons. `manifest.json` itself is the one file that stays at the root.

type ManifestLike = { background?: { service_worker?: string } };

/** `v/<version>/` in a release, `''` in a flat build. */
export function assetDir(manifest: ManifestLike = chrome.runtime.getManifest() as ManifestLike): string {
  const worker = manifest.background?.service_worker;
  if (typeof worker !== 'string') return '';
  const cut = worker.lastIndexOf('/');
  return cut < 0 ? '' : worker.slice(0, cut + 1).replace(/^\/+/, '');
}

/** The path of an extension file named as in the flat build. */
export function assetPath(path: string, manifest?: ManifestLike): string {
  return assetDir(manifest) + path.replace(/^\/+/, '');
}

/** `chrome.runtime.getURL` for an extension file named as in the flat build. */
export function assetURL(path: string): string {
  return chrome.runtime.getURL(assetPath(path));
}
