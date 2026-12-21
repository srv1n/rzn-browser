export function fixtureBuildSettings(env = process.env) {
  const testBridge = env.RZN_PAGE_TEST_BRIDGE_ENABLED === '1';
  const documentCapture = testBridge && env.RZN_DOCUMENT_CAPTURE === '1';
  const offlineFixture = testBridge && (env.RZN_OFFLINE_FIXTURE === '1' || documentCapture);
  const standaloneFixture = offlineFixture && !documentCapture && env.RZN_STANDALONE_FIXTURE === '1';
  const variant = standaloneFixture ? 'standalone-fixture'
    : documentCapture ? 'document-capture'
    : offlineFixture ? 'offline-fixture' : undefined;
  return { testBridge, documentCapture, offlineFixture, standaloneFixture, variant };
}

export const fixtureDefines = {
  __RZN_STANDALONE_FIXTURE__: JSON.stringify(fixtureBuildSettings().standaloneFixture),
};
