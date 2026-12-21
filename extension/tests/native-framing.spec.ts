import { expect, test } from '@playwright/test';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseJobEnvelope, type JobMessage } from '../src/fleet/jobContract';
import { manifestContentHash } from '../src/fleet/manifestHash';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = process.env.RZN_BROWSER_BIN || path.join(root, 'target/debug/rzn-browser');
const native = process.env.RZN_NATIVE_HOST_BIN || path.join(root, 'target/debug/rzn-native-host');
const extensionId = 'a'.repeat(32);
const instance = 'framed-port-profile';
const fixtureOutput = {
  type: 'rzn.items/v2', listing: 'feed', next_cursor: null,
  items: [{key: 'reddit:thread:aaa111', title: 'Post aaa111'}],
};

// Match the current bridge contract, which the real CLI checks before job submission.
const capabilities = Object.fromEntries([
  'content_keepalive_port', 'native_host_stdout_heartbeat', 'native_roundtrip_ping_health',
  'native_port_epoch_fencing', 'workflow_session_epoch_fencing', 'broker_watchdog',
  'request_lease_cancellation', 'watchdog_queue_unblock', 'epoch_chain_identity',
  'native_control_epoch_fencing', 'supervisor_bridge_response_fencing', 'health_beacon',
  'auxiliary_path_lease_guards', 'control_plane_queue_bypass', 'watchdog_session_quarantine',
  'port_scoped_disconnect_suppression', 'native_message_frame_cap',
].map(name => [name, true]));

async function stop(child: ChildProcess | undefined) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

test('real CLI and native host carry a whole job and its WASM result over framed stdio', async () => {
  // The Chrome peer is simulated. The processes, manifest, WASM and native frames are real.
  const {default: initRunner, runWorkflow} = await import('../src/runner/pkg/rzn_runner.js');
  await initRunner({module_or_path: await readFile(new URL('../src/runner/pkg/rzn_runner_bg.wasm', import.meta.url))});
  const manifestPath = path.join(root, 'workflows/reddit/reddit-listing.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const expectedHash = await manifestContentHash(manifest);
  const home = await mkdtemp('/tmp/rzn-port-');
  const app = path.join(home, 'app');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('RZN_'))),
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'), XDG_DATA_HOME: path.join(home, '.local/share'),
    ...(process.platform === 'darwin' && {CFFIXED_USER_HOME: home}),
    RZN_APP_BASE_DIR: app, RZN_SUPERVISOR_APP_BASE: app,
  };
  const command = (args: string[]) => exec(cli, args, {env, timeout: 10_000, cwd: root});
  const supervisor = spawn(cli, ['supervisor', 'serve', '--app-base', app], {env, stdio: ['ignore', 'ignore', 'pipe']});
  let diagnostics = '';
  supervisor.stderr.on('data', bytes => { diagnostics += bytes; });
  supervisor.on('error', error => { diagnostics += error.message; });
  let host: ReturnType<typeof spawn> | undefined;
  try {
    const socket = path.join(app, 'run/rzn-supervisor.sock');
    const token = path.join(app, 'secure/rzn-supervisor-token');
    await expect.poll(async () => await stat(socket).then(file => file.isSocket(), () => false)
      && await stat(token).then(file => file.size > 0, () => false),
    {timeout: 5000, message: 'isolated supervisor socket and token'}).toBe(true);
    const port = host = spawn(native, [`chrome-extension://${extensionId}/`, '--socket', socket, '--token', token], {env});
    port.stderr.on('data', bytes => { diagnostics += bytes; });
    const received: Array<{requester: unknown; job: unknown}> = [];
    const browserCalls: string[] = [];
    let terminal: Extract<JobMessage, {type: 'job_status_reply'}> | undefined;

    function send(message: object) {
      const bytes = Buffer.from(JSON.stringify(message));
      const prefix = Buffer.alloc(4);
      prefix.writeUInt32LE(bytes.length);
      port.stdin.write(Buffer.concat([prefix, bytes]));
    }

    async function servePort() {
      let buffer = Buffer.alloc(0);
      for await (const chunk of port.stdout) {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4) {
          const size = buffer.readUInt32LE();
          if (buffer.length < 4 + size) break;
          const {cmd, req_id, payload, rzn_bridge} = JSON.parse(buffer.subarray(4, 4 + size).toString());
          buffer = buffer.subarray(4 + size);
          if (cmd === 'native_host_heartbeat') continue;
          const reply = (result: object) => send({cmd: cmd + '_response', req_id, success: true, result});
          if (cmd === 'ping') {
            reply({pong: true, browser: 'chromium', extension_target: 'chromium', extension_id: extensionId,
              browser_instance_id: instance, extension_worker_boot_id: 'framed-port-worker',
              bridge_contract_version: 9, whole_jobs: 1, capabilities, ...rzn_bridge});
          } else if (cmd === 'job_status') {
            reply(terminal ?? {type: 'job_status_reply', job_id: payload.job_id, status: 'running'});
          } else if (cmd === 'job_submit') {
            received.push({requester: payload.requester, job: payload.job});
            const job = await parseJobEnvelope(payload.job, 'local');
            const notify = (message: JobMessage) => send({cmd: 'job_message', payload: {requester: payload.requester, message}});
            reply({type: 'job_submit_reply', job_id: job.job_id, status: 'running'});
            const runResult = await runWorkflow(job.manifest, job.params, {
              runId: job.job_id, workflowHash: job.workflow_hash, screenshots: false, snapshotMode: 'none',
              session: {origin: 'local', jobId: job.job_id, site: manifest.system},
            }, async (method: string, params: {step?: {type: string; url?: string}}) => {
              if (method === 'browser.session_open') {
                browserCalls.push('open');
                return {success: true, session_id: 'fixture-session'};
              }
              if (method === 'browser.session_close') {
                browserCalls.push('close');
                return {success: true};
              }
              if (method !== 'browser.execute_step' || !params.step) throw Error(`Unexpected browser call: ${method}`);
              browserCalls.push(params.step.type);
              if (params.step.type === 'navigate_to_url') {
                expect(params.step.url).toBe('https://old.reddit.com/r/NewParents/top/?t=all&limit=2&after=');
              }
              return {success: true, result: params.step.type === 'execute_javascript' ? fixtureOutput : true};
            }, (event: {type: string; index: number; total: number; step_id: string; step_type: string}) => {
              if (event.type === 'step_start') notify({type: 'job_event', job_id: job.job_id, status: 'running', event});
            });
            expect(runResult.status, JSON.stringify(runResult)).toBe('succeeded');
            terminal = {type: 'job_status_reply', job_id: job.job_id, status: 'succeeded', result: {
              workflow_hash: job.workflow_hash, result_hash: await manifestContentHash(runResult),
              run_result: runResult, artifacts: [],
            }};
            notify(terminal);
          } else {
            throw Error(`Unexpected command on real native host: ${cmd}`);
          }
        }
      }
      throw Error('Native messaging EOF: ' + diagnostics);
    }

    const portEnded = Promise.race([servePort(), once(port, 'error').then(([error]) => {throw error;})]);
    void portEnded.catch(() => {});
    await Promise.race([portEnded, expect.poll(async () => {
      const {stdout} = await command(['browser', 'targets', '--app-base', app, '--json']);
      return JSON.parse(stdout).targets?.map((target: {browser_instance_id: string}) => target.browser_instance_id);
    }, {timeout: 12_000}).toEqual([instance])]);

    const {stdout} = await Promise.race([portEnded, command(['run', manifestPath, '--app-base', app,
      '--browser-instance', instance, '--snapshot', 'none', '--param', 'subreddit=NewParents', '--param', 'limit=2'])]);
    const resultJson = stdout.match(/^\{\n[\s\S]*?^\}$/m)?.[0];
    expect(resultJson, stdout).toBeDefined();
    const result = JSON.parse(resultJson!);
    expect(result).toMatchObject({version: 'rzn.run_result', run_id: expect.stringMatching(/^local-/),
      workflow_id: manifest.id, status: 'succeeded', output: fixtureOutput});
    expect(received).toEqual([{requester: expect.stringMatching(/^desktop:[0-9a-f]{64}$/), job: {
      job_id: result.run_id, workflow_id: manifest.id, workflow_hash: expectedHash, manifest,
      params: {subreddit: 'NewParents', limit: '2'},
      options: {snapshot: 'none', keep_tab_open: false, screenshots: true},
    }}]);
    expect(terminal?.result?.run_result).toMatchObject({run_id: result.run_id, output: result.output});
    expect(browserCalls).toEqual(['open', 'navigate_to_url', 'wait_for_element', 'execute_javascript', 'close']);
  } finally {
    await stop(host);
    await stop(supervisor);
    await rm(home, {recursive: true, force: true});
  }
});
