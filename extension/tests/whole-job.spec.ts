import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { browserBundle } from './fixtures/browserBundle';
import { canonical, listingGolden } from './fixtures/fake-reddit-fleet';
import { inBrowser, startFixture } from './fixtures/workflowBrowser';
const listing = JSON.parse(fs.readFileSync(new URL('../../workflows/reddit/reddit-listing.json', import.meta.url), 'utf8'));
const search = JSON.parse(fs.readFileSync(new URL('./fixtures/timing/arxiv/arxiv-search.json', import.meta.url), 'utf8'));
const reviews = JSON.parse(fs.readFileSync(new URL('./fixtures/timing/appstore/app-details.json', import.meta.url), 'utf8'));

const cases = [
  {manifest: listing, params: {subreddit: 'NewParents', limit: 25}, golden: listingGolden},
  {manifest: search, params: {search_query: 'fixture query'}, golden: [{
    abstract: 'Fixture abstract', arxiv_id: 'arXiv:1234.5678', authors: 'Fixture Author',
    categories: 'cs.IR', paper_url: '/abs/1234.5678', pdf_link: '/pdf/1234.5678', title: 'Fixture paper',
  }]},
  {manifest: reviews, params: {app_id: '123'}, golden: [{title: 'First review'}, {title: 'Second review'}]},
];

test('whole jobs use the same DOM and packaged runner for local and catalog sources', async () => {
  test.setTimeout(100_000);
  const fixture = await startFixture();
  try {
    fs.cpSync(browserBundle, path.join(fixture.dir, 'extension'), {recursive: true});
    for (const cloud of [false, true]) {
      await inBrowser(fixture, async worker => {
        for (const {manifest, params, golden} of cases) {
          const workflow_hash = createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex');
          const job = {job_id: (cloud ? 'cloud-' : 'local-') + manifest.system,
            workflow_id: manifest.id, workflow_hash, params, options: {}, ...(!cloud && {manifest})};
          const catalog = cloud ? {[manifest.id + ':' + workflow_hash]: manifest} : undefined;
          const denials = await worker.evaluate(async ({job, catalog, manifest, cloud}) => {
            let opened = 0;
            const onCreated = () => { opened++; };
            chrome.tabs.onCreated.addListener(onCreated);
            try {
              const failures = [];
              for (const invalid of [
                {...job, workflow_hash: '0'.repeat(64)},
                {...job, params: {...job.params, undeclared: true}},
                ...(cloud ? [
                  {...job, manifest}, {...job, options: {tab_ref: 'rzn://browser/test/tab/5'}},
                  {...job, options: {keep_tab_open: true}},
                ] : []),
              ]) {
                try {
                  await (globalThis as any).__rznTestJob(invalid, catalog);
                  failures.push('accepted');
                } catch (error: any) { failures.push(error.code); }
              }
              return {opened, failures};
            } finally { chrome.tabs.onCreated.removeListener(onCreated); }
          }, {job, catalog, manifest, cloud});
          expect(denials).toEqual({opened: 0, failures: cloud
            ? ['catalog_lookup_failed', 'invalid_inputs', 'manifest_forbidden', 'outside_grant', 'outside_grant']
            : ['manifest_mismatch', 'invalid_inputs']});
          const {result, events} = await worker.evaluate(({job, catalog}) =>
            (globalThis as any).__rznTestJob(job, catalog), {job, catalog});
          expect(result.run_result, JSON.stringify(result.run_result)).toMatchObject({
            run_id: job.job_id, workflow_id: manifest.id, status: 'succeeded',
          });
          expect(events.filter((e: string) => e === 'result')).toHaveLength(1);
          expect(result.run_result.output).toEqual(golden);
        }
      });
    }
  } finally {
    fixture.server.closeAllConnections();
    fixture.server.close();
    fs.rmSync(fixture.dir, {recursive: true, force: true});
  }
});
