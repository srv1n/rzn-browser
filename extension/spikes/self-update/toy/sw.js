// BFL-T-0050 spike: the toy extension's service worker. The same file is served as v/1/sw.js
// (in the folder the person unzipped) and v/2/sw.js (written by the extension itself, way A).
// Every probe result is POSTed to the harness (run.ts) at HARNESS.
const HARNESS = 'http://127.0.0.1:__PORT__';
const VERSION = chrome.runtime.getManifest().version;
const report = (probe, result) =>
  fetch(`${HARNESS}/report`, { method: 'POST', body: JSON.stringify({ version: VERSION, sw: location.pathname, probe, result }) }).catch(() => undefined);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** chrome.downloads.download, then wait until it completes or is interrupted. */
async function download(options) {
  let id;
  try {
    id = await chrome.downloads.download(options);
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
  for (let i = 0; i < 100; i++) {
    const [item] = await chrome.downloads.search({ id });
    if (item && item.state !== 'in_progress') return { id, state: item.state, danger: item.danger, error: item.error, filename: item.filename };
    if (item && item.danger && item.danger !== 'safe' && item.danger !== 'accepted') {
      // Held for the person to keep or discard.
      await sleep(1500);
      const [again] = await chrome.downloads.search({ id });
      return { id, state: again.state, danger: again.danger, held: true, filename: again.filename };
    }
    await sleep(100);
  }
  const [item] = await chrome.downloads.search({ id });
  return { id, state: item?.state, danger: item?.danger, timeout: true, filename: item?.filename };
}

/** Read a file of the extension's own folder back through its own URL (spec 5.2 step 2). */
async function readBack(path) {
  try {
    const response = await fetch(chrome.runtime.getURL(path), { cache: 'no-store' });
    return response.ok ? (await response.text()).slice(0, 60) : `HTTP ${response.status}`;
  } catch (error) {
    return `fetch failed: ${error?.message ?? error}`;
  }
}

async function runV1() {
  const { mode } = await (await fetch(`${HARNESS}/mode`)).json();
  await report('start', { ua: navigator.userAgent, mode });
  await report('page_open', await chrome.tabs.create({ url: `${HARNESS}/page?id=${chrome.runtime.id}` }).then(() => 'ok', (e) => String(e)));

  if (mode === 'ask') {
    // "Ask where to save each file" on: saveAs false explicitly, then the preference's default.
    for (const saveAs of [false, undefined]) {
      const options = { url: `${HARNESS}/files/probe.js`, filename: `rzn-extension/probe/ask-${saveAs}.js`, conflictAction: 'overwrite' };
      if (saveAs !== undefined) options.saveAs = saveAs;
      const result = await Promise.race([download(options), sleep(8000).then(() => ({ timeout: 'no answer in 8 s' }))]);
      await report(`ask_saveAs_${saveAs}`, { ...result, read_back: await readBack(`probe/ask-${saveAs}.js`) });
    }
    await report('done', true);
    return;
  }

  // Q1: each file type into the loaded folder, overwrite twice.
  const ids = [];
  for (const ext of ['js', 'wasm', 'html', 'json']) {
    const first = await download({ url: `${HARNESS}/files/probe.${ext}`, filename: `rzn-extension/v/2/probe.${ext}`, conflictAction: 'overwrite', saveAs: false });
    const second = await download({ url: `${HARNESS}/files/probe.${ext}?again`, filename: `rzn-extension/v/2/probe.${ext}`, conflictAction: 'overwrite', saveAs: false });
    ids.push(first.id, second.id);
    await report(`download_${ext}`, { first, second, read_back: await readBack(`v/2/probe.${ext}`) });
  }
  // A data: URL instead of an http one (the updater may verify bytes first, then write them).
  const dataUrl = `data:text/javascript;base64,${btoa('/* from a data url */')}`;
  const fromData = await download({ url: dataUrl, filename: 'rzn-extension/v/2/data.js', conflictAction: 'overwrite', saveAs: false });
  await report('download_data_url', { ...fromData, read_back: await readBack('v/2/data.js') });

  // What the person sees: the downloads UI can be turned off with downloads.ui.
  try {
    await chrome.downloads.setUiOptions({ enabled: false });
    await report('setUiOptions', 'ok');
  } catch (error) {
    await report('setUiOptions', String(error?.message ?? error));
  }

  // Q5: remove a downloaded file, then erase its history entry.
  const victim = await download({ url: `${HARNESS}/files/probe.js`, filename: 'rzn-extension/v/old/victim.js', conflictAction: 'overwrite', saveAs: false });
  let removed;
  try {
    await chrome.downloads.removeFile(victim.id);
    removed = 'ok';
  } catch (error) {
    removed = String(error?.message ?? error);
  }
  const erased = await chrome.downloads.erase({ id: victim.id }).then((x) => x, (e) => String(e));
  await report('removeFile', { removed, read_back_after: await readBack('v/old/victim.js'), erased });
  // A file the extension did not download (it came in the zip) has no download id.
  await report('zip_file_ids', (await chrome.downloads.search({ filenameRegex: 'v/1/' })).length);

  // Q3+Q4: write version 2 (worker, content script, resource), then manifest.json last, then reload.
  for (const path of ['v/2/sw.js', 'v/2/cs.js', 'v/2/war.txt']) {
    const result = await download({ url: `${HARNESS}/files/${path}`, filename: `rzn-extension/${path}`, conflictAction: 'overwrite', saveAs: false });
    if (result.state !== 'complete') await report(`write_${path}`, result);
  }
  const manifest = await download({ url: `${HARNESS}/files/manifest.json`, filename: 'rzn-extension/manifest.json', conflictAction: 'overwrite', saveAs: false });
  const seen = JSON.parse((await (await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' })).text()) || '{}');
  await report('manifest_written', { ...manifest, version_on_disk: seen.version, worker_on_disk: seen.background?.service_worker });
  // Erase all history entries so the downloads list stays clean.
  for (const id of ids) await chrome.downloads.erase({ id }).catch(() => undefined);
  await report('reloading', true);
  chrome.runtime.reload();
}

async function runV2() {
  await report('start', { ua: navigator.userAgent });
  await chrome.tabs.create({ url: `${HARNESS}/page?id=${chrome.runtime.id}` });
  await sleep(4000);
  await report('done', true);
}

(VERSION.startsWith('2') ? runV2() : runV1()).catch((error) => report('error', String(error?.stack ?? error)));
