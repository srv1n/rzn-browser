// Requires the same explicit offline opt-in as the background fixture build.
export const standaloneFixtureBuild =
  process.env.RZN_STANDALONE_FIXTURE === '1' &&
  process.env.RZN_OFFLINE_FIXTURE === '1' &&
  process.env.RZN_PAGE_TEST_BRIDGE_ENABLED === '1' &&
  process.env.RZN_WHOLE_JOB_DEMO !== '1';

export const fixtureDefines = {
  __RZN_STANDALONE_FIXTURE__: JSON.stringify(standaloneFixtureBuild),
};
