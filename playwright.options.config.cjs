const { defineConfig } = require('@playwright/test');
const { StrKey } = require('@stellar/stellar-sdk');

const port = 31862;
const existingServer = process.env.OPTIONS_TEST_BASE_URL;
const baseURL = existingServer || 'http://127.0.0.1:' + port;
const testnetContract = StrKey.encodeContract(new Uint8Array(32).fill(7));

module.exports = defineConfig({
  testDir: './tests',
  testMatch: 'options-browser.spec.cjs',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: 'list',
  use: { baseURL, channel: process.env.OPTIONS_TEST_BROWSER_CHANNEL || undefined, trace: 'retain-on-failure' },
  webServer: existingServer ? undefined : {
    command: 'npm run dev -- --hostname 127.0.0.1 --port ' + port,
    url: baseURL + '/options',
    env: {
      NEXT_PUBLIC_BLUX_APP_ID: 'options-browser-fixture',
      NEXT_PUBLIC_OPTIONS_TESTNET_CONTRACT_ID: testnetContract,
      NEXT_PUBLIC_OPTIONS_MAINNET_CONTRACT_ID: '',
      NEXT_TELEMETRY_DISABLED: '1',
    },
    timeout: 120_000,
  },
});
