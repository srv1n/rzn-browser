import { test, expect } from '@playwright/test';
import { withSitePolicyFixture } from './fixtures/site-policy';

test('local grants: a different account cannot read or erase a private export', async () => {
  test.skip(process.env.RZN_WHOLE_JOB_DEMO !== '1', 'requires the offline worker fixture');
  await withSitePolicyFixture((_req, res) => res.end('fixture'), async ({context, worker, origin}) => {
    const page = await context.newPage();
    await page.goto(origin);
    expect(await page.evaluate(() => typeof (window as any).__rznFixtureOpenFiles)).toBe('undefined');
    const observations = await worker.evaluate(async () => {
      const open = (globalThis as any).__rznFixtureOpenFiles;
      const grant = {recipient: 'a', grantId: 'export-1', runId: 'private', kind: 'export', expiresAt: Date.now() + 60000};
      let live: typeof grant | null = grant;
      const current = async () => live;
      const owner = await open(grant, current);
      const saved = await owner.save('sample.txt', new TextEncoder().encode('private sample'));
      const before = await (await owner.read('sample.txt')).text();
      live = {...grant, recipient: 'b'};
      const switched = await owner.read('sample.txt');
      const other = await open(live, current);
      const cross = await other.read('sample.txt');
      const denied = await owner.erase();
      live = null;
      const revoked = await owner.read('sample.txt');
      live = grant;
      const reopened = await open(grant, current);
      const same = await (await reopened.read('sample.txt')).text() === before;
      const removed = await reopened.erase();
      return {saved, content: before === 'private sample', switched, cross, denied, revoked, same, removed,
        after: await owner.read('sample.txt')};
    });
    expect(observations).toEqual({saved: true, content: true, switched: null, cross: null, denied: false,
      revoked: null, same: true, removed: true, after: null});
  });
});
