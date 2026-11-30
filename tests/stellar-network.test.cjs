const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const ts = require('typescript');
const sdk = require('@stellar/stellar-sdk');

const issuer = sdk.Keypair.random().publicKey();
function fixture() {
  const env = {
    NODE_ENV: "production",
    NEXT_PUBLIC_PERPETUALS_PAYMENT_DESTINATION: issuer,
  };
  const cache = new Map();
  let fetcher = () => { throw new Error('Unexpected network request'); };
  function load(filename) {
    if (cache.has(filename)) return cache.get(filename).exports;
    const moduleRecord = { exports: {} };
    cache.set(filename, moduleRecord);
    const localRequire = createRequire(filename);
    const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    vm.runInNewContext(source, {
      module: moduleRecord, exports: moduleRecord.exports, process: { env }, URL, AbortController, AbortSignal, setTimeout, clearTimeout,
      fetch: (...args) => fetcher(...args),
      require: id => id === '@bluxcc/react' ? { StellarSdk: sdk }
        : id.startsWith('.') && !id.endsWith('.json') ? load(path.resolve(path.dirname(filename), id + '.ts')) : localRequire(id),
    }, { filename });
    return moduleRecord.exports;
  }
  return {
    load: name => load(path.resolve(__dirname, '../components', name + '.ts')),
    fetch: fn => { fetcher = fn; },
  };
}

for (const network of ['testnet', 'mainnet']) {
  test(`${network} uses its own Horizon, passphrase, and explorer`, async () => {
    const f = fixture();
    const spot = f.load('spot-network');
    const selected = spot.spotNetwork(network);
    assert.equal(spot.spotNetwork().id, 'mainnet');
    assert.equal(selected.passphrase, network === 'mainnet' ? sdk.Networks.PUBLIC : sdk.Networks.TESTNET);
    assert.equal(selected.horizonUrl, network === 'mainnet' ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org');
    assert.equal(selected.explorerBaseUrl, `https://stellar.expert/explorer/${network === 'mainnet' ? 'public' : 'testnet'}`);
    const alternate = spot.spotNetwork(network === 'mainnet' ? 'testnet' : 'mainnet');
    const utils = f.load('spot-utils');
    f.fetch(async url => ({ ok: true, json: async () => ({ network_passphrase: url.startsWith(selected.horizonUrl) ? selected.passphrase : alternate.passphrase }) }));
    await utils.verifySpotNetwork(network);
    await utils.verifySpotNetwork(alternate.id);
    const hash = 'a'.repeat(64);
    assert.equal(utils.spotTransactionUrl(hash, network), `${selected.explorerBaseUrl}/tx/${hash}`);
    f.fetch(async () => ({ ok: true, json: async () => ({ network_passphrase: alternate.passphrase }) }));
    await assert.rejects(utils.verifySpotNetwork(network), /configured Horizon endpoint is not Stellar/);
  });
}

test('Perpetuals demo payment preflight reads only Testnet', async () => {
  const f = fixture();
  const payment = f.load('stellar-testnet-payment');
  const urls = [];
  f.fetch(async url => {
    urls.push(new URL(url));
    return { ok: true, json: async () => ({}) };
  });
  await assert.rejects(payment.preparePerpetualsTestnetPayment(issuer, '1'), /account response did not match/);
  assert.equal(urls.length, 4);
  assert.ok(urls.every(url => url.origin === 'https://horizon-testnet.stellar.org'));
});
