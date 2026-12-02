// Fixture-page check for reddit/whoami's read step (s3) on old Reddit's header.
// Run: node workflows/reddit/reddit-whoami.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { page, runStep } from '../../scripts/workflow_samples/fake_dom.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const wf = JSON.parse(fs.readFileSync(path.join(here, 'reddit-whoami.json'), 'utf8'));

// Logged in: the header's user link.
page(`<html><body class="listing-page loggedin"><div id="header"><div id="header-bottom-right">
  <span class="user"><a href="https://old.reddit.com/user/Some_User-1/">Some_User-1</a>&nbsp;(<span class="userkarma" title="post karma">42</span>)</span>
  <span class="separator">|</span><a class="pref-lang" href="https://old.reddit.com/prefs/">preferences</a>
</div></div><div id="siteTable"></div></body></html>`, 'https://old.reddit.com/');
assert.deepEqual(await runStep(wf, 's3'), { account: 'some_user-1' });

// Logged in, header not matched: the page's own config names the user.
page(`<html><body class="loggedin"><div id="header"></div></body></html>`, 'https://old.reddit.com/', { r: { config: { logged: 'CfgUser' } } });
assert.deepEqual(await runStep(wf, 's3'), { account: 'cfguser' });

// Logged out: the header offers a login.
page(`<html><body class="listing-page"><div id="header"><div id="header-bottom-right">
  <span class="user">Want to join? <a href="https://www.reddit.com/login/" class="login-required login-link">Log in or sign up</a> in seconds.</span>
</div></div></body></html>`, 'https://old.reddit.com/', { r: { config: { logged: false } } });
await assert.rejects(runStep(wf, 's3'), /^Error: login required: reddit is logged out in this browser$/);

console.log('ok');
