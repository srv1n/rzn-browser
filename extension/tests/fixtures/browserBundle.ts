import { fileURLToPath } from 'node:url';

const variant = process.env.RZN_WHOLE_JOB_DEMO === '1' ? 'whole-job-demo'
  : process.env.RZN_OFFLINE_FIXTURE === '1' ? 'offline-fixture' : null;
export const browserBundle = fileURLToPath(new URL(
  variant ? '../../.build/' + variant + '/dist/chrome' : '../../dist/chrome', import.meta.url,
));
