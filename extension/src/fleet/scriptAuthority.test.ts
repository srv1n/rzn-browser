import { afterEach, describe, expect, it, vi } from 'vitest';
import listing from '../../../workflows/reddit/reddit-listing.json';
import { fixtureConsumer, fixtureOutput } from '../runner/fixtureHarness';
import { brokerStepFunction, runWithStep } from '../runner';
import { createWholeJobConsumer, validateWholeJob } from '../../tests/fixtures/pinnedConsumer';
import { manifestContentHash } from './catalog';
import {
  demoPersonalRead, REVIEWED_DIGEST, type PersonalReadGrant,
} from '../../tests/fixtures/pinnedConsumer';
import { verifyEnrolledLocalScript } from './scriptAuthority';

const job = {
  job_id: 'script', workflow_id: listing.id, workflow_hash: REVIEWED_DIGEST,
  params: {subreddit: 'NewParents', limit: 2},
};
const mine = () => ({...job, lane: 'mine', lease_expires_at_ms: Date.now() + 60_000});
const digest = async (value: unknown) => 'sha256:' + await manifestContentHash(value);
const desktop = {
  source: 'local', pairing: 'desktop:' + 'a'.repeat(64),
  origin: 'https://old.reddit.com', account: 'guest', action: 'execute_script',
} as const;

afterEach(() => vi.unstubAllGlobals());

describe('trusted_local_scripts_preserved', () => {
  it('verifies the enrolled copy unchanged; a same-ID user file cannot shadow the packaged revision', async () => {
    const file = structuredClone(listing);
    file.steps[2].action.inputs.script = 'return document.title;';
    const local = {...job, workflow_hash: await digest(file)};
    const grant = {
      namespace: 'user' as const, workflowId: file.id, digest: local.workflow_hash, inputsDigest: await digest(local.params),
      pairing: desktop.pairing, origin: desktop.origin, account: desktop.account, action: desktop.action,
    };
    const read = vi.fn(async () => file);
    const verified = await verifyEnrolledLocalScript(local, desktop, grant, read);
    expect(verified.manifest).toEqual(file);
    file.steps[2].action.inputs.script = 'return document.URL;';
    expect(verified.manifest.steps[2].action.inputs.script).toBe('return document.title;');
    fixtureConsumer(); // real WASM, stubbed browser operations
    const scripts: string[] = [];
    const commands: string[] = [];
    const result = await runWithStep(verified.manifest, verified.params as Record<string, unknown>,
      {source: 'local', workflowHash: local.workflow_hash}, brokerStepFunction(async message => {
        commands.push(message.cmd);
        if (message.cmd === 'session_open') return {success: true, result: {session_id: 'enrolled-local-session'}};
        const script = message.payload?.step?.script;
        if (script) scripts.push(script);
        return {ok: true, success: true, result: script ? fixtureOutput : true};
      }));
    expect(result.status).toBe('succeeded');
    expect(scripts).toEqual(['return document.title;']);
    expect(commands).toEqual(['session_open', 'execute_step', 'execute_step', 'execute_step', 'session_close']);
    await expect(verifyEnrolledLocalScript(local, desktop, grant, read)).rejects.toMatchObject({code: 'workflow_digest_mismatch'});
    await expect(validateWholeJob(local, 'local')).rejects.toMatchObject({code: 'workflow_digest_mismatch'});
    await expect(validateWholeJob({...mine(), workflow_hash: local.workflow_hash}, 'fleet')).rejects.toMatchObject({code: 'workflow_digest_mismatch'});
    expect(await validateWholeJob(job, 'local', () => null)).toEqual(job.params);
    expect(await validateWholeJob(mine(), 'fleet')).toEqual(job.params);
  });

  it('denies a changed pairing, scope or cloud source before reading the enrolled file', async () => {
    const grant = {
      namespace: 'user' as const, workflowId: listing.id, digest: REVIEWED_DIGEST, inputsDigest: await digest(job.params),
      pairing: desktop.pairing, origin: desktop.origin, account: desktop.account, action: desktop.action,
    };
    const read = vi.fn(async () => listing);
    for (const change of [{pairing: 'desktop:' + 'b'.repeat(64)}, {origin: 'https://example.invalid'}, {account: 'other'}, {source: 'fleet' as const}]) {
      await expect(verifyEnrolledLocalScript(job, {...desktop, ...change}, grant, read)).rejects.toMatchObject({code: 'outside_grant'});
    }
    await expect(verifyEnrolledLocalScript({...job, params: {...job.params, limit: 3}}, desktop, grant, read)).rejects.toMatchObject({code: 'outside_grant'});
    const hidden = {...job.params, ['__proto__']: {extra: true}};
    await expect(verifyEnrolledLocalScript({...job, params: hidden}, desktop, grant, read)).rejects.toMatchObject({code: 'outside_grant'});
    expect(read).not.toHaveBeenCalled();
  });
});

describe('no_remote_code_substitution', () => {
  it.each([
    {manifest: listing}, {namespace: 'user'}, {source: 'local'}, {workflow_id: 'user/reddit/listing'},
    {workflow_hash: 'sha256:' + '0'.repeat(64)}, {effect: 'read_only'}, {params: {...job.params, script: 'return 1;'}},
    {contract: {script: 'return 1;'}},
  ])('rejects a remote override before WASM or browser dispatch (%#)', async change => {
    const dispatch = vi.fn(), invoke = vi.fn();
    const outcome = await createWholeJobConsumer(dispatch, invoke)({...mine(), ...change} as ReturnType<typeof mine>, 'fleet');
    expect(outcome.status).toBe('failed');
    expect(invoke).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([null, {namespace: 'user'}, {effect: 'unknown'}, {account: 'other'}, {expiresAtMs: 1}, {digest: 'different'}])(
    'requires a current independent grant for the reviewed effect (%#)', async change => {
      const read = () => change && {...demoPersonalRead, ...change} as PersonalReadGrant;
      await expect(validateWholeJob(mine(), 'fleet', read)).rejects.toMatchObject({code: 'outside_grant'});
    });

  it('stops after a personal grant is withdrawn between WASM steps', async () => {
    fixtureConsumer(); // install the packaged WASM fixture
    const executed: string[] = [];
    const commands: string[] = [];
    let approved = true;
    const consume = createWholeJobConsumer(async message => {
      commands.push(message.cmd);
      if (message.cmd === 'session_open') return {success: true, result: {session_id: 'enrolled-fleet-session'}};
      if (message.cmd === 'execute_step') {
        executed.push(message.payload.step.type ?? message.payload.step.kind);
        approved = false;
      }
      return {ok: true, success: true, result: true};
    }, () => {}, undefined, () => approved ? demoPersonalRead : null);
    const outcome = await consume(mine(), 'fleet');
    expect(outcome.status).not.toBe('succeeded');
    expect(executed).toEqual(['navigate_to_url']);
    expect(commands).toEqual(['session_open', 'execute_step', 'session_close']);
  });
});

it.each(['pool', 'team'])('shared_script_rejected: %s cannot borrow a reviewed personal read', async lane => {
  const dispatch = vi.fn(), invoke = vi.fn();
  const outcome = await createWholeJobConsumer(dispatch, invoke)({...mine(), lane}, 'fleet');
  expect(outcome.run_result.error).toMatchObject({code: 'outside_grant'});
  expect(invoke).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});
