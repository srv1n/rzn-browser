import { fileURLToPath } from 'node:url';
import { fixtureBuildSettings } from '../../fixtureBuild';

const { variant } = fixtureBuildSettings();
export const browserBundle = (!variant && process.env.RZN_TEST_BUNDLE) || fileURLToPath(new URL(
  variant ? '../../.build/' + variant + '/dist/chrome' : '../../dist/chrome', import.meta.url,
));
