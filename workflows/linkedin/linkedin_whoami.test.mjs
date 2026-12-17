// Fixture-page check for linkedin/whoami's read step (s3): the public profile slug read on the
// feed itself (left-rail identity card, the page's own Me record, or the Me menu), and
// "login required" when logged out. Run: node workflows/linkedin/linkedin_whoami.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { El, page, runStep } from '../../scripts/workflow_samples/fake_dom.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const wf = JSON.parse(fs.readFileSync(path.join(here, 'linkedin_whoami.json'), 'utf8'));
const nav = `<header id="global-nav"><ul><li class="global-nav__me"><button class="global-nav__primary-link global-nav__primary-link-me-menu-trigger">Me</button></li></ul></header>`;

// 1. Left-rail identity card on /feed/ (a feed post's author link comes later and is ignored).
page(`<html><body>${nav}<main><aside><div class="feed-identity-module">
  <a href="https://www.linkedin.com/in/Jane-Doe-12ab34/?miniProfileUrn=urn" class="ember-view">Jane Doe</a>
</div></aside><div class="feed-shared-update-v2"><a href="/in/someone-else/">Someone</a></div></main></body></html>`, 'https://www.linkedin.com/feed/');
assert.deepEqual(await runStep(wf, 's3'), { account: 'jane-doe-12ab34' });

// Current feed: an unrelated post can precede the signed-in identity card.
page(`<html><body><main><article><a href="/in/other/">Other</a></article>
<div componentkey="feedIdentityModuleComponentRef"><div><a href="/in/Self-Test/">Me</a></div></div>
</main></body></html>`, 'https://www.linkedin.com/feed/');
assert.deepEqual(await runStep(wf, 's3'), { account: 'self-test' });

// 2. No rail card: the Me record the page ships in a <code> block.
const me = JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', '*miniProfile': 'urn:li:fs_miniProfile:ME' },
  included: [{ entityUrn: 'urn:li:fs_miniProfile:OTHER', publicIdentifier: 'not-me' }, { entityUrn: 'urn:li:fs_miniProfile:ME', publicIdentifier: 'j-doe' }] });
page(`<html><body>${nav}<code id="bpr-guid-1">${me.replace(/&/g, '&amp;')}</code><main></main></body></html>`, 'https://www.linkedin.com/feed/');
assert.deepEqual(await runStep(wf, 's3'), { account: 'j-doe' });

// 3. Neither: the Me menu, opened and closed in place, has the View profile link.
const doc = page(`<html><body>${nav}<main></main></body></html>`, 'https://www.linkedin.com/feed/');
const trigger = doc.querySelector('.global-nav__me button');
let opens = 0;
trigger.onclick = () => {
  opens += 1;
  const li = doc.querySelector('.global-nav__me');
  if (opens === 1) li.append(new El('div', { class: 'global-nav__me-content' }).append(new El('a', { href: '/in/menu-slug/' })));
};
assert.deepEqual(await runStep(wf, 's3'), { account: 'menu-slug' });
assert.equal(opens, 2, 'the menu is closed again');

// Logged out: /feed/ sends the browser to the login page.
page(`<html><body><form class="login__form"><a href="/signup">Join now</a></form></body></html>`, 'https://www.linkedin.com/login?session_redirect=%2Ffeed%2F');
await assert.rejects(runStep(wf, 's3'), /^Error: login required: linkedin is logged out in this browser$/);

// Logged out on the guest home page.
page(`<html><body><nav><a class="nav__button-secondary" href="https://www.linkedin.com/login">Sign in</a></nav></body></html>`, 'https://www.linkedin.com/');
await assert.rejects(runStep(wf, 's3'), /login required/);

console.log('ok');
