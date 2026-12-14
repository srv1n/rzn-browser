import { fileURLToPath } from 'node:url';
import { fixtureBuildSettings } from '../../fixtureBuild';

const { variant } = fixtureBuildSettings();
export const browserBundle = fileURLToPath(new URL(
  variant ? '../../.build/' + variant + '/dist/chrome' : '../../dist/chrome', import.meta.url,
));
