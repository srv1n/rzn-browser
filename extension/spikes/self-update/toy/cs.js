// BFL-T-0050 spike: the toy content script, served as v/1/cs.js and v/2/cs.js.
fetch('/report', {
  method: 'POST',
  body: JSON.stringify({ version: chrome.runtime.getManifest().version, probe: 'content_script', result: { url: location.href } }),
}).catch(() => undefined);
