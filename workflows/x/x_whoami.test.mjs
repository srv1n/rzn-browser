// Fixture-page check for x/whoami's read step (s3): the handle from a logged-in home page, and
// "login required" on a logged-out one. Run: node workflows/x/x_whoami.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { page, runStep } from '../../scripts/workflow_samples/fake_dom.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const wf = JSON.parse(fs.readFileSync(path.join(here, 'x_whoami.json'), 'utf8'));

// Logged in: the left nav as x.com/home renders it.
page(`<html><body><div id="react-root"><header role="banner"><nav role="navigation">
  <a href="/home" data-testid="AppTabBar_Home_Link">Home</a>
  <a href="/Jack_Dorsey" data-testid="AppTabBar_Profile_Link" aria-label="Profile">Profile</a>
</nav><button data-testid="SideNav_AccountSwitcher_Button"><span>Jack</span><span>@Jack_Dorsey</span></button></header>
<main role="main"><article data-testid="tweet">a post</article></main></div></body></html>`, 'https://x.com/home');
assert.deepEqual(await runStep(wf, 's3'), { account: 'jack_dorsey' });

// Logged in, the Profile link not rendered yet: the account switcher names the account.
page(`<html><body><header><button data-testid="SideNav_AccountSwitcher_Button"><span>Ann</span><span>@ann_b</span></button></header></body></html>`, 'https://x.com/home');
assert.deepEqual(await runStep(wf, 's3'), { account: 'ann_b' });

// Logged in, nav without data-testid (x.com since Dec 2026): the aria-labelled Profile link.
page(`<html><body><nav><a href="/home" aria-label="Home">Home</a><a href="/Ann_B" aria-label="Profile">Profile</a></nav></body></html>`, 'https://x.com/home');
assert.deepEqual(await runStep(wf, 's3'), { account: 'ann_b' });

// Logged out: x.com/home sends the browser to the login flow.
page(`<html><body><main><a href="/login" data-testid="loginButton">Sign in</a></main></body></html>`, 'https://x.com/i/flow/login?redirect_after_login=%2Fhome');
await assert.rejects(runStep(wf, 's3'), /^Error: login required: x is logged out in this browser$/);

// Logged out on the landing page.
page(`<html><body><a href="/i/flow/signup" data-testid="signupButton">Create account</a><a href="/login">Sign in</a></body></html>`, 'https://x.com/');
await assert.rejects(runStep(wf, 's3'), /login required/);

console.log('ok');
