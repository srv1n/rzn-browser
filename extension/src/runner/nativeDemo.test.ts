import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { fixtureConsumer, fixtureOutput } from './fixtureHarness';
import { REVIEWED_DIGEST } from '../../tests/fixtures/pinnedConsumer';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const cli = process.env.RZN_BROWSER_BIN || path.join(root, 'target/debug/rzn-browser');
const native = process.env.RZN_NATIVE_HOST_BIN || path.join(root, 'target/debug/rzn-native-host');

async function stop(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

it.skipIf(process.env.RZN_WHOLE_JOB_DEMO !== '1')('real CLI and native host deliver one complete job and its matching WASM terminal over framed stdio', async () => {
  const home = await mkdtemp('/tmp/rzn-port-');
  const app = path.join(home, 'app');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('RZN_'))),
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), RZN_APP_BASE_DIR: app, RZN_SUPERVISOR_APP_BASE: app };
  const command = (args: string[]) => exec(cli, args, {env, timeout: 10_000, cwd: root});
  const supervisor = spawn(cli, ['supervisor', 'serve', '--app-base', app], {env, stdio: ['ignore','ignore','pipe']});
  let diagnostics = '';
  supervisor.stderr.on('data', bytes => { diagnostics += bytes; });
  let host: ReturnType<typeof spawn> | undefined;
  try {
    const steps: string[] = [];
    const invocations: string[] = [];
    const consume = fixtureConsumer(steps, invocations);
    const socket = path.join(app, 'run/rzn-supervisor.sock');
    await expect.poll(async () => {
      if (supervisor.exitCode !== null) throw Error('Supervisor exited: ' + diagnostics);
      return stat(socket).then(file => file.isSocket(), () => false);
    }, {timeout: 5000}).toBe(true);
    host = spawn(native, ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
      '--socket', socket, '--token', path.join(app, 'secure/rzn-supervisor-token')], {env});
    const port = host;
    port.stderr!.on('data', bytes => { diagnostics += bytes; });
    const nativeCommands: string[] = [];
    const receivedJobs: unknown[] = [];
    async function servePort() {
      let buffer = Buffer.alloc(0);
      for await (const chunk of port.stdout!) {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4) {
          const size = buffer.readUInt32LE();
          if (buffer.length < 4 + size) break;
          const message = JSON.parse(buffer.subarray(4, 4 + size).toString());
          buffer = buffer.subarray(4 + size);
          if (message.cmd === 'native_host_heartbeat') continue;
          nativeCommands.push(message.cmd);
          let result;
          if (message.cmd === 'demo_job_submit') {
            receivedJobs.push(message.payload.job);
            result = await consume(message.payload.job, 'local');
          } else if (message.cmd === 'ping') {
            result = {pong: true, browser: 'chromium', extension_target: 'chromium',
              browser_instance_id: 'framed-port-profile', extension_worker_boot_id: 'framed-port-worker'};
          } else {
            throw Error('Unexpected command on real native host: ' + message.cmd);
          }
          const bytes = Buffer.from(JSON.stringify({cmd: message.cmd + '_response', req_id: message.req_id, success: true, result}));
          const prefix = Buffer.alloc(4);
          prefix.writeUInt32LE(bytes.length);
          port.stdin!.write(Buffer.concat([prefix, bytes]));
        }
      }
    }
    const portEnded = servePort().then(() => {throw Error('Native messaging EOF: ' + diagnostics);});
    void portEnded.catch(() => {});
    await expect.poll(async () => {
      if (supervisor.exitCode !== null || host?.exitCode != null) throw Error('Fixture process exited: ' + diagnostics);
      try {
        const {stdout} = await command(['browser', 'targets', '--app-base', app, '--json']);
        return JSON.parse(stdout).targets?.length;
      } catch { return 0; }
    }, {timeout: 12_000}).toBe(1);
    const input = {job_id: 'local-port-fixture', workflow_id: 'reddit/listing', workflow_hash: REVIEWED_DIGEST,
      params: {subreddit: 'NewParents', limit: 2}};
    const {stdout} = await Promise.race([command(['demo-job','--app-base', app, '--job', JSON.stringify(input)]), portEnded]);
    expect(JSON.parse(stdout)).toMatchObject({job_id: input.job_id, workflow_hash: REVIEWED_DIGEST, status: 'succeeded',
      result_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/), run_result: {run_id: input.job_id, output: fixtureOutput}});
    expect(receivedJobs).toEqual([input]);
    expect(nativeCommands.filter(cmd => cmd !== 'ping')).toEqual(['demo_job_submit']);
    expect(invocations).toEqual([input.job_id]);
    expect(steps.length).toBeGreaterThan(0);
  } finally {
    await stop(host);
    await stop(supervisor);
    vi.unstubAllGlobals();
    await rm(home, {recursive: true, force: true});
  }
}, 30_000);
