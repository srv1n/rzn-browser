// BFL-T-0050: a reload of a --load-extension build keeps it only with Developer mode on (run: bun x playwright test -c spikes/self-update).
import { chromium, test, type BrowserContext } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const built = path.resolve(__dirname, '../../dist/chrome');

async function version(context: BrowserContext, id: string) {
  const p = await context.newPage();
  try { await p.goto(`chrome-extension://${id}/popup.html`); return await p.evaluate(() => chrome.runtime.getManifest().version); }
  catch (e) { return String(e).slice(0, 60); } finally { await p.close(); }
}
async function extensionsPage(context: BrowserContext) {
  const p = await context.newPage();
  await p.goto('chrome://extensions');
  await p.waitForTimeout(1000);
  const text = await p.evaluate(() => {
    const mgr = document.querySelector('extensions-manager') as any;
    const items = mgr?.shadowRoot?.querySelector('extensions-item-list')?.shadowRoot?.querySelectorAll('extensions-item') ?? [];
    return [...items].map((i: any) => i.shadowRoot?.textContent?.replace(/\s+/g, ' ').slice(0, 300)).join(' | ');
  });
  await p.close();
  return text;
}

for (const mode of ['plain', 'in-place', 'rm-rebuild']) {
  test(`reload ${mode}`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-dbg-'));
    const run = (sig: string) => execFileSync('bun', ['scripts/build-ext.ts', '--target', 'chrome', '--source-dir', built, '--dist-root', root, '--build-signature', sig], { cwd: repoRoot });
    run('20261203T120000Z');
    const ext = path.join(root, 'chrome');
    fs.mkdirSync(path.join(root, 'p', 'Default'), { recursive: true });
    fs.writeFileSync(path.join(root, 'p', 'Default', 'Preferences'), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
    const context = await chromium.launchPersistentContext(path.join(root, 'p'), { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
    let w = context.serviceWorkers().find((x) => x.url().endsWith('/background.js'));
    while (!w) { await new Promise((r) => setTimeout(r, 200)); w = context.serviceWorkers().find((x) => x.url().endsWith('/background.js')); }
    console.log('workers', context.serviceWorkers().map((x) => x.url()));
    const id = new URL(w.url()).host;
    console.log('dev mode pref:', JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, 'p', 'Default', 'Preferences'), 'utf8')).extensions?.ui));
    {
      const p = await context.newPage();
      await p.goto('chrome://extensions');
      const on = await p.evaluate(() => {
        const t = (document.querySelector('extensions-manager') as any).shadowRoot.querySelector('extensions-toolbar').shadowRoot.querySelector('#devMode');
        if (!t.checked) t.click();
        return t.checked;
      });
      console.log('dev mode toggle now', on);
      await p.close();
    }
    // Stop the extension reloading itself, so this test drives the reload.
    await w.evaluate(() => chrome.storage.local.set({ 'fleet.selfReload': { reloaded_for: '2026.1203.1200.1' } }));
    if (mode === 'in-place') {
      const m = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
      m.version = '2026.1203.1200.1';
      fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(m));
    } else if (mode === 'rm-rebuild') {
      run('20261203T120001Z');
    }
    await w.evaluate(() => chrome.runtime.reload()).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 3000));
    console.log(mode, 'version after reload:', await version(context, id));
    console.log(mode, 'extensions page:', await extensionsPage(context));
    await context.close();
  });
}
