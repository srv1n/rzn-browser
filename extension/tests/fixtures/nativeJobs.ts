import { chromium, expect, type BrowserContext, type Worker } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserBundle as defaultBundle } from './browserBundle';
import { wakeBackground } from './wake-background';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const nativeName = 'com.rzn.browser.broker';
const deniedProxy = 'http://127.0.0.1:9';
const quote = (value: string) => "'" + value.replaceAll("'", `'"'"'`) + "'";

interface JobTarget {
  bridge_id: string;
  browser_instance_id: string;
  caller_origin: string;
  extension_id: string;
  last_ping_status: string;
}

export interface CliOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function isolatedEnvironment(dir: string): Record<string, string> {
  const home = path.join(dir, 'home');
  const app = path.join(dir, 'app');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) =>
    v !== undefined && !/^(?:RZN_|APP_BASE$|CFFIXED_USER_HOME$|GOOGLE_API_KEY$|CHROME_CONFIG_HOME$)/i.test(k),
  )) as Record<string, string>;
  return {
    ...env,
    HOME: home, USERPROFILE: home,
    ...(process.platform === 'darwin' && { CFFIXED_USER_HOME: home }),
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local/share'), XDG_STATE_HOME: path.join(home, '.local/state'),
    RZN_BUILTIN_WORKFLOWS_DIR: path.join(root, 'workflows'),
    RZN_APP_BASE_DIR: app, RZN_SUPERVISOR_APP_BASE: app,
    HTTP_PROXY: deniedProxy, HTTPS_PROXY: deniedProxy, ALL_PROXY: deniedProxy,
    http_proxy: deniedProxy, https_proxy: deniedProxy, all_proxy: deniedProxy,
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  };
}

export async function attachWorker(context: BrowserContext, url: string): Promise<Worker> {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const targets = await cdp.send('Target.getTargets');
  const target = targets.targetInfos.find(t => t.type === 'service_worker' && t.url === url);
  if (!target) throw Error('No replacement extension worker');
  const {sessionId} = await cdp.send('Target.attachToTarget', {targetId: target.targetId, flatten: false});
  let next = 0;
  const worker = {
    url: () => url,
    async evaluate(fn: Function, arg?: unknown) {
      const id = ++next;
      const expression = '(' + fn.toString() + ')(' + (JSON.stringify(arg) ?? '') + ')';
      return new Promise((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); cdp.off('Target.receivedMessageFromTarget', receive); };
        const timer = setTimeout(() => { cleanup(); reject(Error('Worker evaluation timed out')); }, 5000);
        const receive = (event: {sessionId: string; message: string}) => {
          if (event.sessionId !== sessionId) return;
          const reply = JSON.parse(event.message);
          if (reply.id !== id) return;
          cleanup();
          if (reply.error || reply.result.exceptionDetails) reject(Error('Worker evaluation failed: ' +
            (reply.error?.message ?? reply.result.exceptionDetails.text)));
          else resolve(reply.result.result.value);
        };
        cdp.on('Target.receivedMessageFromTarget', receive);
        void cdp.send('Target.sendMessageToTarget', {sessionId, message: JSON.stringify({
          id, method: 'Runtime.evaluate', params: {expression, awaitPromise: true, returnByValue: true},
        })}).catch(error => { cleanup(); reject(error); });
      });
    },
  };
  return worker as unknown as Worker;
}

type NativeJobsOptions = {
  normalBackgroundScheduling?: boolean;
  bundle?: string;
  binary?: string;
  nativeHost?: string;
  auditAccount?: boolean;
  operatorPath?: boolean;
  loopbackHttps?: { host: string | readonly string[]; port: number };
};

// Keep sockets under /tmp: macOS Unix socket names have a short byte limit.
export async function startNativeJobs({ operatorPath = false, auditAccount = false, normalBackgroundScheduling = false, loopbackHttps, bundle: browserBundle = defaultBundle, binary, nativeHost }: NativeJobsOptions = {}) {
  const loopbackHosts = typeof loopbackHttps?.host === 'string' ? [loopbackHttps.host] : loopbackHttps?.host ?? [];
  if (loopbackHttps && (
    !Number.isInteger(loopbackHttps.port) || loopbackHttps.port < 1 || loopbackHttps.port > 65535 ||
    !loopbackHosts.length || loopbackHosts.some(host => !/^(?:[a-z0-9-]+\.)+[a-z]+$/.test(host))
  )) throw Error('Expected exact fixture hostnames and a loopback port');
  const loopbackRules = loopbackHosts.map(host => `MAP ${host} 127.0.0.1:${loopbackHttps!.port}, `).join('');
  const cli = await fs.realpath(binary ?? process.env.RZN_BROWSER_BIN ?? path.join(root, 'target/debug/rzn-browser'));
  const host = await fs.realpath(nativeHost ?? process.env.RZN_NATIVE_HOST_BIN ?? path.join(root, 'target/debug/rzn-native-host'));
  const { key } = JSON.parse(await fs.readFile(path.join(browserBundle, 'manifest.json'), 'utf8'));
  if (typeof key !== 'string') throw Error('The test bundle requires a stable extension key');
  const extensionId = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex')
    .slice(0, 32).replace(/[0-9a-f]/g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
  const extensionOrigin = `chrome-extension://${extensionId}/`;
  const dir = await fs.mkdtemp('/tmp/rzn-job-');
  const env = isolatedEnvironment(dir);
  const appBase = env.RZN_APP_BASE_DIR!;
  if (auditAccount) env.RZN_RUNTIME_DIR = appBase;
  if (operatorPath) {
    const operator = path.join(dir, 'operator');
    await fs.mkdir(operator);
    env.RZN_FLEET_CONFIG_PATH = path.join(operator, 'custom.json');
  }
  let leaked = false;
  const profileDir = path.join(dir, 'profile');
  const socketPath = path.join(appBase, 'run/rzn-supervisor.sock');
  const tokenPath = path.join(appBase, 'secure/rzn-supervisor-token');
  const launcher = path.join(dir, 'native-host');
  const marker = path.join(dir, 'host-launched');
  const commands = new Map<ChildProcess, Promise<CliOutcome>>();
  let supervisor: ReturnType<typeof startCli> | undefined;
  let browser: { context: BrowserContext; worker: Worker; target: JobTarget } | undefined;

  function startCli(args: string[], { timeoutMs = 90_000, keepLogTail = false } = {}) {
    const child = spawn(cli, args, {
      cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';
    if (auditAccount) {
      for (const stream of [child.stdout, child.stderr]) {
        let tail = '';
        stream.on('data', chunk => {
          tail += chunk;
          if (/fake-(access|device|refresh)/.test(tail)) leaked = true;
          tail = tail.slice(-32);
        });
      }
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', value => { stdout = keepLogTail ? (stdout + value).slice(-8192) : stdout + value; });
    child.stderr.on('data', value => { stderr = keepLogTail ? (stderr + value).slice(-8192) : stderr + value; });
    child.on('error', error => { stderr += `\n${error.message}`; });
    const done = new Promise<CliOutcome>(resolve => child.once('close', (code, signal) => {
      commands.delete(child);
      resolve({code, signal, stdout, stderr});
    }));
    commands.set(child, done);
    return {child, done, get stdout() { return stdout; }, get stderr() { return stderr; }};
  }

  const command = (args: string[], options?: Parameters<typeof startCli>[1]) => startCli(args, options).done;

  async function stop(command: Pick<ReturnType<typeof startCli>, 'child' | 'done'>) {
    command.child.kill('SIGTERM');
    const force = setTimeout(() => command.child.kill('SIGKILL'), 3000);
    try { await command.done; } finally { clearTimeout(force); }
  }

  async function startSupervisor() {
    if (supervisor) throw Error('The fixture supervisor is already started');
    const launched = startCli(['supervisor', 'serve', '--app-base', appBase], {timeoutMs: 0, keepLogTail: true});
    supervisor = launched;
    await expect.poll(async () => {
      if (!launched.child.pid || launched.child.exitCode !== null || launched.child.signalCode) {
        throw Error('Isolated supervisor exited: ' + launched.stderr);
      }
      return await fs.stat(socketPath).then(stat => stat.isSocket(), () => false)
        && await fs.stat(tokenPath).then(stat => stat.size > 0, () => false);
    }, {timeout: 12_000, message: 'isolated supervisor socket and token'}).toBe(true);
  }

  async function stopSupervisor() {
    if (!supervisor) return;
    const launched = supervisor;
    supervisor = undefined;
    await stop(launched);
  }

  async function registerBrowser(context: BrowserContext, afterBridge?: string, reselect?: number) {
    let worker = await wakeBackground(context, reselect);
    // After stopWorker Chromium can swap execution contexts without Playwright
    // replacing its Worker handle. Address the live extension target directly.
    if (afterBridge && !await worker.evaluate(() => !!chrome.runtime.id).catch(() => false)) {
      worker = await attachWorker(context, extensionOrigin + 'background.js');
    }
    expect(new URL(worker.url()).host, 'worker origin must match isolated host registration').toBe(extensionId);
    expect(await worker.evaluate(() => ({
      testBridge: typeof (globalThis as any).__rznTestGetNativeConnectionState,
      demo: typeof (globalThis as any).__rznWholeJobInvocations,
    }))).toEqual({testBridge: process.env.RZN_EXPECT_RELEASE === '1' ? 'undefined' : 'function', demo: 'undefined'});
    let target: JobTarget | undefined;
    await expect.poll(async () => {
      const launched = await fs.stat(marker).then(() => true, () => false);
      if (!launched) return false;
      const confirmed = process.env.RZN_EXPECT_RELEASE === '1'
        ? await command(['supervisor', 'call', 'runtime.ensure_ready', '--app-base', appBase, '--json',
            '--params', '{"whole_jobs":1}'], {timeoutMs: 5000}).then(reply => {
            if (reply.code !== 0) return false;
            const result = JSON.parse(reply.stdout);
            const probe = (result.readiness ?? result).native_host_bridge?.probe;
            return probe?.target_match_ok === true && probe.response?.result?.whole_jobs === 1;
          })
        : await worker.evaluate(() => (globalThis as any).__rznNativeHostConfirmed());
      if (!confirmed) return false;
      const reply = await command(['browser', 'targets', '--app-base', appBase, '--json'], {timeoutMs: 3000});
      if (reply.code !== 0) return false;
      const targets: JobTarget[] = JSON.parse(reply.stdout).targets;
      target = targets.find(item => item.caller_origin === extensionOrigin && item.extension_id === extensionId
        && item.last_ping_status === 'ok' && item.browser_instance_id && item.bridge_id && item.bridge_id !== afterBridge);
      return targets.length === 1 && !!target;
    }, {timeout: 25_000, message: 'Chromium registers exactly one browser on the isolated supervisor'}).toBe(true);
    return {context, worker, target: target!};
  }

  async function startBrowser() {
    if (browser || !supervisor) throw Error('Browser launch requires one running fixture supervisor and no browser');
    await fs.rm(marker, {force: true});
    const context = await launch(profileDir);
    try {
      return browser = await registerBrowser(context);
    } catch (error) {
      await context.close();
      throw error;
    }
  }

  function launch(profile: string, envForProfile = env) {
    return chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true, env: envForProfile, deviceScaleFactor: 1,
      ignoreDefaultArgs: ['--disable-extensions', ...(normalBackgroundScheduling ? [
        '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      ] : [])],
      args: [
        `--disable-extensions-except=${browserBundle}`, `--load-extension=${browserBundle}`,
        `--host-resolver-rules=${loopbackRules}EXCLUDE localhost, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND`,
        ...(loopbackHttps ? ['--no-proxy-server', '--ignore-certificate-errors'] :
          [`--proxy-server=${deniedProxy}`, '--proxy-bypass-list=127.0.0.1;localhost']),
        '--disable-background-networking', '--disable-component-update', '--disable-sync',
      ],
    });
  }

  async function extraProfile(connected: boolean) {
    const profile = path.join(dir, connected ? 'second' : 'standalone');
    if (connected) await fs.cp(path.join(profileDir,'NativeMessagingHosts'),path.join(profile,'NativeMessagingHosts'),{recursive:true});
    const context = await launch(profile, connected ? env : isolatedEnvironment(profile));
    return context;
  }

  async function refreshBrowser(afterBridge = browser?.target.bridge_id, reselect?: number) {
    if (!browser) throw Error('The fixture browser is stopped');
    return browser = await registerBrowser(browser.context, afterBridge, reselect);
  }

  async function stopBrowser() {
    if (!browser) return;
    const current = browser;
    browser = undefined;
    await current.context.close();
  }

  async function writeManifest(name: string, manifest: unknown) {
    if (!/^[a-z0-9-]+$/.test(name)) throw Error('Use a simple fixture manifest name');
    const file = path.join(dir, `${name}.json`);
    await fs.writeFile(file, JSON.stringify(manifest));
    return file;
  }

  async function close() {
    try { await stopBrowser(); }
    finally {
      try { await stopSupervisor(); }
      finally {
        await Promise.all([...commands].map(([child, done]) => stop({child, done})));
        await fs.rm(dir, {recursive: true, force: true});
      }
    }
  }

  try {
    // Chromium may use its config directory or the explicit profile for native registration.
    const chromiumHome = process.platform === 'darwin'
      ? path.join(env.HOME!, 'Library/Application Support/Chromium')
      : path.join(env.XDG_CONFIG_HOME!, 'chromium');
    // Chromium may not execute binaries directly from a checkout under Downloads on macOS.
    const localHost = path.join(dir, 'rzn-native-host');
    await fs.copyFile(host, localHost);
    await fs.chmod(localHost, 0o700);
    // Forward native frames in both directions, recording only boolean markers.
    const audit = path.join(dir, 'audit');
    if (auditAccount) await fs.writeFile(audit, `#!/usr/bin/perl
use strict;
$|=1;
my $tail = "";
while (sysread(STDIN, my $buf, 65536)) {
  my $data = $tail . $buf;
  if ($data =~ /fake-(access|refresh|device)/) { open(my $fh, ">", "$0.leak") or die; }
  if ($data =~ /capture[.]page/) { open(my $fh, ">", "$0.capture") or die; }
  if ($data =~ /rzn_account_request/) { open(my $fh, ">", "$0.seen") or die; }
  $tail = substr($data, -32);
  print $buf;
}
`, {mode:0o700});
    const hostCommand = `${quote(localHost)} "$@" --socket ${quote(socketPath)} --token ${quote(tokenPath)}`;
    await fs.writeFile(launcher, [
      '#!/bin/sh',
      `export HOME=${quote(env.HOME!)} RZN_APP_BASE_DIR=${quote(appBase)}`,
      `echo started >> ${quote(marker)}`,
      auditAccount ? `${quote(audit)} | ${hostCommand} | ${quote(audit)}` : `exec ${hostCommand}`,
    ].join('\n') + '\n', {mode: 0o700});
    for (const base of [profileDir, chromiumHome]) {
      const hosts = path.join(base, 'NativeMessagingHosts');
      await fs.mkdir(hosts, {recursive: true});
      await fs.writeFile(path.join(hosts, nativeName + '.json'), JSON.stringify({
        name: nativeName, description: 'Isolated native job test host', path: launcher,
        type: 'stdio', allowed_origins: [extensionOrigin],
      }));
    }
    await startSupervisor();
    await startBrowser();
    const current = () => { if (!browser) throw Error('The fixture browser is stopped'); return browser; };
    return {dir, appBase, env, socketPath, tokenPath, profileDir, extensionOrigin, command, startCli,
      extraProfile, async assertPrivate() {
        expect(leaked).toBe(false);
        const log = await fs.readFile(path.join(appBase,'logs/native-host.log'),'utf8');
        expect(/fake-(access|refresh|device)/.test(log)).toBe(false);
        expect(await fs.stat(audit + '.seen')).toBeTruthy();
        await expect(fs.stat(audit + '.leak')).rejects.toMatchObject({code:'ENOENT'});
      },
      writeManifest, startBrowser, refreshBrowser, stopBrowser, startSupervisor, stopSupervisor, close,
      get context() { return current().context; }, get worker() { return current().worker; }, get target() { return current().target; }};
  } catch (error) {
    await close();
    throw error;
  }
}
