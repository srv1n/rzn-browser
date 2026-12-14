import {test, expect} from '@playwright/test';
import {withSitePolicyFixture} from './fixtures/site-policy';

// Exercise the installed worker queue with actual browser navigations. The
// orchestration below is a queue probe, not proof of workflow parity.
test('independent work tabs overlap while a second Reddit tab waits', async () => {
  test.skip(process.env.RZN_WHOLE_JOB_DEMO !== '1', 'requires the isolated queue harness');
  const requests: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  await withSitePolicyFixture(async (req, res) => {
    const id = req.url?.slice(1);
    if (!id || !['r1','r2','li'].includes(id)) { res.writeHead(204).end(); return; }
    requests.push(id);
    if (id === 'r1') await blocked;
    res.writeHead(200, {'Content-Type': 'text/html'}).end('<title>' + id + '</title>');
  }, async ({context, worker, origin}) => {
    const personal = await context.newPage();
    await personal.bringToFront();
    const status = (id: string) => worker.evaluate(id =>
      (globalThis as any).__rznFleet.queue.status('probe', id)?.status, id);
    const submit = (jobId: string, site: string) => worker.evaluate(async ({jobId,site,origin}) => {
      const queue = (globalThis as any).__rznFleet.queue;
      await queue.ready;
      return queue.submit({jobId, site, account:'guest', requester:'probe', payload:{}, deadlineMs:Date.now()+20000}, async () => {
        const tab = await chrome.tabs.create({active:false, url:origin+'/'+jobId});
        try {
          for (let i=0; i<300; i++) {
            const page = await chrome.tabs.get(tab.id!);
            if (page.active) throw new Error('stole focus');
            if (page.status === 'complete' && page.title === jobId) return jobId;
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          throw new Error('page did not finish');
        } finally { await chrome.tabs.remove(tab.id!); }
      }).status;
    }, {jobId,site,origin});
    try {
      expect(await submit('r1','reddit')).toBe('running');
      await expect.poll(() => requests.slice()).toEqual(['r1']);
      expect(await submit('r2','old.reddit.com')).toBe('queued');
      expect(await submit('li','linkedin')).toBe('running');
      await expect.poll(() => status('li')).toBe('succeeded');
      expect(await status('r1')).toBe('running');
      expect(await status('r2')).toBe('queued');
      expect(requests).toEqual(['r1','li']);
    } finally { release(); }
    await expect.poll(() => status('r2')).toBe('succeeded');
    expect(await status('r1')).toBe('succeeded');
    expect(requests).toEqual(['r1','li','r2']);
    expect(await personal.evaluate(() => document.visibilityState)).toBe('visible');
  });
});
