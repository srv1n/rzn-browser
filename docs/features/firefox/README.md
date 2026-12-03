# Firefox (desktop and Android)

Tusker BFL-T-0055 (backend repo), spec `docs/plans/browser-fleet/open-pool.md` section 7.

## Spike result

Date: 3 Dec 2026. Firefox 161.0.1 (release, downloaded by `@puppeteer/browsers` into
`.tmp/browsers`, throwaway profile; no personal browser or profile used). No Android device or
emulator was available, so every Android answer below comes from Mozilla's documentation only.

### What was run

`extension/firefox/spike.mjs` drives the Firefox build over WebDriver BiDi (puppeteer-core):

1. Installs the build as a temporary add-on. The extension opens its own Account tab on install.
2. Presses **Sign in to RZN**, as a person would. The real code path runs: PKCE, the sign-in tab,
   the tab watcher catching the return address, the token trade, enrollment-code mint and
   enrollment. `app.rzn.ai` is a local fake server reached through a PAC file and a local proxy.
3. Hands one `reddit/listing` job to the fake server. The extension claims it on check-in, runs
   the catalog manifest unchanged through the WASM runner against a local `old.reddit.com`
   fixture, and posts the result.

Result: **PASS**. The run signed in, enrolled as `extension_actor`, claimed the job on the third
check-in and posted `succeeded` with items `reddit:thread:aaa111` and `reddit:thread:bbb222`. The
run took about 0.5 s. It passed 4 runs out of 4 with the dev check-in hook.

With no hook (waiting for the extension's own alarm), the job was claimed after 28 s and passed
3 runs out of 5. The 2 failures are a real bug, described under "What does not work" below.
Evidence: `extension/firefox/evidence/last-run.txt`.

The same run against the real server: `GET https://app.rzn.ai/oauth/authorize` with the Firefox
return address answers **400**. With the Chrome address it answers 200. So a real sign-in needs
one server change.

### What had to change

| Change | Where | Why |
|---|---|---|
| Firefox manifest overlay | `extension/src/manifest.firefox.json` | `background.scripts` (an event page). Gecko id `browser@rzn.ai`, `strict_min_version` 128, `data_collection_permissions` |
| Manifest builder | `extension/firefox/build-manifest.ts` | Base plus overlay. Drops `key`, `version_name`, `background.service_worker` and the `debugger` permission. Adds `identity` |
| Build target | `extension/firefox/build.sh` | Same six vite bundles and runner WASM, output to `dist/firefox`. The Chrome `build.sh` and `scripts/build-ext.ts` are untouched |
| Sign-in return address | `src/dashboard/account/signin.ts` (one line) | The address was `https://<runtime id>.chromiumapp.org/`. In Firefox the runtime id is `browser@rzn.ai`, so it became `https://browser@rzn.ai.chromiumapp.org/`. The fix uses `identity.getRedirectURL()` when present, which gives `https://b052a0f17a662df83ba60299fab60f5fa7bb5b2b.extensions.allizom.org/`. Chrome has no `identity` permission, so it keeps its old address |
| `webNavigation` filters | `src/background.ts`, 5 calls | `addListener(fn, { tabId, frameId: 0 })` throws in Firefox: "Property url is required", so every `navigate_to_url` failed. Chrome ignored the bad filter. Every listener already checks the tab and frame in its body, so the argument is dropped |
| Missing native host | `src/background.ts`, 3 lines | Firefox puts the reason on `port.error` ("No such native application …"), not on `runtime.lastError`. Before the fix, the extension took the disconnect as a normal drop and retried with fast backoff |

Chrome after these edits: `extension-fleet-job.spec.ts` and `extension-runner-spike.spec.ts`
passed (6 of 6). `vitest` passed for the account, manifest and messaging tests.

### What does not work, or is not done

- **Sign-in on the real server:** the `rzn-browser` client accepts only the chromiumapp.org
  address (backend migration 0048). It needs a migration that adds
  `https://b052a0f17a662df83ba60299fab60f5fa7bb5b2b.extensions.allizom.org/`. The hash comes from
  the gecko id, so the id must stay `browser@rzn.ai`.
- **Stale job leases (fixed):** each attempt to reach the missing native host
  advances the native port epoch. An in-extension job whose lease was taken before the attempt
  then failed with "broker request lease is stale". This caused the 2 failed alarm-driven runs.
  - Dev builds retry every 1 s; production retries every 5 min, but alarm wake-ups also reconnect.
  - Chrome had it too: test A4 in `extension-fleet-job.spec.ts` (a 4 s page load) failed this way.
  - Fix: in-extension steps take leases on no native port, so a helper connecting, failing or
    dropping cannot cancel them. "Connected to native host" is logged, and the helper counts as
    connected, only after the host's first message; `connectNative` returns a port even with no
    host installed.
- **No `debugger` API:**
  - Fails: the CDP rungs of trusted typing and key presses, `upload_file`
    (`DOM.setFileInputFiles`), the cross-origin frame router, `x/x_screenshot` (the only
    `requires_cdp: true` workflow), and the CDP network-capture backend.
  - Untested in Firefox: 16 workflows ask for CDP eval (`use_cdp`/`use_cdp_eval`): all
    LinkedIn, YouTube and `reddit-submit`. They need the nonce fallback or a non-CDP path.
  - Works by design: X capture on the page backend (BFL-T-0038) never attaches the debugger.
- **Native helper:** `nativeMessaging` works on Firefox desktop. It needs a separate host manifest
  in `~/Library/Application Support/Mozilla/NativeMessagingHosts/` with `allowed_extensions:
  ["browser@rzn.ai"]`. Not built.
- **Build target name:** `buildInfo.ts` maps `firefox` to `unknown` in check-in metadata. That is
  harmless for the spike.
- **Self-update:** the zip self-reload (BFL-T-0049) is a Chrome mechanism. Firefox updates itself
  from `browser_specific_settings.gecko.update_url` and an `updates.json`, both over HTTPS.
- **Not tested:** the event page being unloaded mid-job (the Chrome A3 case).
- **Lint:** `web-ext lint` gives 0 errors and 50 warnings: 36 debugger calls, `innerHTML` in the
  dashboard and popup, `new Function` in the step runner, and the icon size.

### The five points

Sources were fetched on 3 Dec 2026. Each date given is the page's own "last update"; MDN pages
show none.

**1. Signing and distribution (desktop).**
- **Not one-click "automatic".** `web-ext sign --channel=unlisted` needs an AMO account and an
  API key and secret (JWT issuer and secret). The command waits up to 15 min for approval by
  default.
  - Mozilla: "all add-ons undergo automated validation before they are signed" and "it can take
    up to 24 hours", longer if it goes to manual review.
  - Unlisted add-ons are "subject to be manually reviewed at any time after submission", and
    reviews "may result in the rejection of current or previous versions".
  - Sources: [web-ext command reference](https://extensionworkshop.com/documentation/develop/web-ext-command-reference/)
    (web-ext 10, Mar 2026);
    [Signing and distribution overview](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/)
    (21 Aug 2024).
- **Self-hosted updates work.**
  - `gecko.update_url` points to an `updates.json`, both over HTTPS. Firefox checks daily.
  - The URL is fixed into every installed copy.
  - MV3 needs an explicit gecko id.
  - New submissions since 3 Nov 2025 need `data_collection_permissions`.
  - Sources: [Updating your extension](https://extensionworkshop.com/documentation/manage/updating-your-extension/)
    (20 Jun 2019);
    [Extensions and the add-on ID](https://extensionworkshop.com/documentation/develop/extensions-and-the-add-on-id/)
    (5 Jan 2026);
    [MDN browser_specific_settings](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/browser_specific_settings).
- **Install from our own page:** `InstallTrigger` was removed in Firefox 144. On desktop, a plain link to the
  signed `.xpi` should open Firefox's install prompt. This was not checked here.
  - Source: [Self-distribution](https://extensionworkshop.com/documentation/publish/self-distribution/)
    (12 Sep 2022).
- **Section 7 was right** that updates come from our URL and that Mozilla can block the add-on
  later. It was wrong that signing is automatic and instant: plan for minutes in the usual case
  and up to 24 h.

**2. Remote code policy.**
- **The rule:**
  - "Add-ons must be self-contained and not load remote code for execution."
  - "All Listed and Self-distributed Add-ons are subject to these policies", and Mozilla "may
    reject or block affected versions or entire add-ons".
  - Source: [Add-on policies](https://extensionworkshop.com/documentation/publish/add-on-policies/)
    (1 Dec 2026).
- **How our code meets it:**
  - Each `execute_javascript` step's script comes from the server catalog. It runs in the page
    as `new AsyncFunction(..., body)` through `scripting.executeScript`
    (`background.ts`, the eval wrapper). Read plainly, that is remote code, and lint flags it as
    `DANGEROUS_EVAL`.
  - Declarative JSON steps interpreted by bundled code are not addressed by the policy text.
  - Both readings are our inference; no page rules on this exact case.
- **MV3 CSP:** `'unsafe-eval'` is not allowed and `'wasm-unsafe-eval'` is, so the WASM runner
  is fine.
  - Source: [MDN content_security_policy](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/content_security_policy).
- **Measured:** `world: "MAIN"` (Firefox 128+) worked for both the content scripts and
  `executeScript`.
- **Section 7 was right.** This is the real blocker: a signed build that runs catalog scripts
  can be blocked remotely, and a block disables every install.

**3. MV3 background, sign-in, `debugger`, `nativeMessaging`.**
- **Background:** "`background.service_worker` is not supported". Firefox runs
  `background.scripts` as an event page. MDN recommends listing both keys.
  - Source: [MDN background](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background).
  - Measured: the unchanged IIFE background bundle runs as an event page.
    `storage.session`, `alarms`, `scripting`, `tabs` and `webNavigation` work. The alarm woke the
    page for check-ins.
- **Return address:**
  - `identity.getRedirectURL()` returns a fixed domain with a subdomain derived from the add-on
    id. Measured: `https://b052a0f17a662df83ba60299fab60f5fa7bb5b2b.extensions.allizom.org/`.
  - Loopback `http://127.0.0.1/mozoauth2/<subdomain>` is allowed from Firefox 86.
  - `identity` is not on Firefox for Android.
  - Source: [MDN identity](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/identity).
  - Our sign-in does not use `launchWebAuthFlow`. It watches a normal tab. Measured: this works
    in Firefox, because the tab reports the return URL before the page fails to load.
- **`debugger`:** "Chrome's debugger API is not implemented."
  - Source: [MDN Chrome incompatibilities](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Chrome_incompatibilities).
  - Measured: `typeof chrome.debugger === 'undefined'`.
- **Other APIs:** `offscreen` is not present either (measured).
- **`nativeMessaging`:** works on desktop with Mozilla's own host-manifest folder. It is not
  available on Android, where only privileged GeckoView extensions have it.
  - Source: [MDN native manifests](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_manifests).

**4. Firefox for Android: what release can install** (docs only; no device).
- **Section 7 was wrong here.** Release Firefox for Android can install a signed self-hosted
  `.xpi`.
  - The path: Settings, About Firefox, tap the logo five times, then Settings, "Install
    Extension from File".
  - Installing by tapping a download link does not work on Android, and unsigned files are refused.
  - Sources: [Install a self-distributed extension](https://extensionworkshop.com/documentation/publish/install-self-distributed/)
    (18 Oct 2026);
    [Mozilla staff on Discourse](https://discourse.mozilla.org/t/is-add-on-loading-from-file-possible-in-firefox-for-android-139-0-4/144353)
    (25 Jun 2025).
- **Other install routes:**
  - AMO-listed add-ons are open to Android since Dec 2023
    ([Mozilla blog](https://blog.mozilla.org/en/mozilla/new-extensions-youll-love-now-available-on-firefox-for-android/)).
  - The custom-collection route is documented only for Beta and Nightly.
  - Either way, the hidden-menu route is not a path for ordinary people.
- **The manifest** needs `browser_specific_settings.gecko_android` (even `{}`). Without it the
  add-on is desktop-only.

**5. Testing on Android, and background limits** (docs only).
- **`web-ext run -t firefox-android`** works with adb, USB debugging and Firefox's "Remote
  debugging via USB", including release (`--firefox-apk org.mozilla.firefox`). Not run: no
  device was attached (`adb devices` was empty) and no emulator is installed.
  - Source: [Developing extensions for Firefox for Android](https://extensionworkshop.com/documentation/develop/developing-extensions-for-firefox-for-android/)
    (18 Oct 2026).
- **Background:** "Background service workers aren't supported on Firefox for Android", and
  Mozilla recommends MV2 for Android. Android kills the extension process often. Event pages are
  meant to survive that; open bugs report missed wake-ups (Bugzilla 1578286, 1905505, 1932263,
  from search results, not fetched).
- **Missing on Android:**
  - `downloads` (the files sink), `identity` and `nativeMessaging` are absent.
  - `debugger` is absent too, as on desktop.
- **Section 7's expectation stands:** jobs only while Firefox is open in front and the screen is on.

### Effort for a full desktop port

| Work | Estimate |
|---|---|
| Server: register the Firefox return address (migration plus deploy) | 0.5 day |
| Runner leases independent of the native port (fixes the stale-lease bug for both browsers) | 0.5 to 1 day |
| Enroll with a capability that says "no CDP", so the server never routes CDP-needing workflows (`x_screenshot`, uploads, CDP eval) to Firefox; check the 16 CDP-eval workflows on the nonce fallback | 2 to 3 days |
| `buildInfo` target, Firefox native-host manifest in the helper installer, disable the zip self-reload on Firefox | 1 day |
| Firefox test lane: the spike driver as a kept suite (sign-in, job, event-page unload) | 1 to 2 days |
| Signing in the release pipeline (`web-ext sign --channel=unlisted`), `updates.json` on our domain, join-page link | 1 day |
| Remote-code compliance: workflow scripts bundled in the signed build, catalog keeps only data; each script change is a new signed version | 3 to 5 days, plus a slower fix cadence |

Total: about 1.5 weeks without the compliance work, which runs against Mozilla's policy and risks a
block. With it, about 2.5 weeks.

Android adds:
- MV2 or event-page tuning
- a build-time return address (no `identity`)
- no files sink
- a hidden-menu install or an AMO listing with full review

It would be useful only while the app is in front.

### Recommendation

- **Desktop: not now.** The port is mechanically small: four code fixes and one server
  migration were enough to sign in and run a job. The blocker is policy. A signed build that runs
  catalog scripts breaks Mozilla's remote-code rule, and a block switches off every install at
  once. Do it together with the Chrome Web Store, once workflow scripts ship inside the build.
  Then Firefox is about 1.5 weeks and gives what Chrome's zip path lacks: a one-click install
  and automatic updates.
- **Android: no.** Install needs a hidden menu or an AMO listing. There is no `downloads`,
  `identity`, `debugger` or native helper. Android kills the background, so jobs run only with the
  app in front.
- **Land now, whatever the decision:** the `webNavigation` filter fix and the stale-lease fix.
  Both are latent Chrome bugs.

### Steps for Sarav

- An AMO account and an API key/secret (addons.mozilla.org, Developer Hub, API credentials),
  only if the port goes ahead. Nothing was created or submitted here.
- The decision on the remote-code question. Asking Mozilla's reviewers before signing is an
  option.

### Reproduce

```sh
cd extension/firefox && bun install
bunx @puppeteer/browsers install firefox@stable --path ../../.tmp/browsers
cd .. && RZN_PAGE_TEST_BRIDGE_ENABLED=1 bash firefox/build.sh
node firefox/spike.mjs                  # dev check-in hook
RZN_FF_ALARM=1 node firefox/spike.mjs   # the extension's own alarm
(cd firefox && bunx web-ext lint --source-dir ../dist/firefox)
```
