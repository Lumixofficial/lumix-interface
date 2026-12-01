const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const { Account, BASE_FEE, Contract, Keypair, Networks, StrKey, TransactionBuilder, scValToNative } = require('@stellar/stellar-sdk');

require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(
  fs.readFileSync(filename, 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
).outputText, filename);

const options = require('../components/options-contract.ts');
const { optionsDeployment } = require('../components/runtime-config.ts');

const wallet = Keypair.random();
const trader = wallet.publicKey();
const contract = StrKey.encodeContract(new Uint8Array(32).fill(7));
const terms = { side: 'Buy', kind: 'Put', expiry: 1_800_000_000, amount: 21_000_000n, strike: 12_500_000_000_001n, premium: 6_000_000n };

test('options deployment is independent per network and expiry configuration is optional', (t) => {
  const testId = 'NEXT_PUBLIC_OPTIONS_TESTNET_CONTRACT_ID';
  const mainId = 'NEXT_PUBLIC_OPTIONS_MAINNET_CONTRACT_ID';
  const expiry = 'NEXT_PUBLIC_OPTIONS_TESTNET_EXPIRIES';
  for (const key of [testId, mainId, expiry]) {
    const original = process.env[key];
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    delete process.env[key];
  }
  process.env[testId] = ' ' + contract + ' ';
  assert.deepEqual(optionsDeployment('testnet'), { contractId: contract, expiries: [] });
  assert.equal(optionsDeployment('mainnet'), undefined);
  process.env[expiry] = '1800000001, missing, 1800000000, 1800000000, -5';
  assert.deepEqual(optionsDeployment('testnet').expiries, [1800000000, 1800000001]);
});

test('constructs the exact Soroban order request at the scales used by the contract', () => {
  const [traderScVal, request] = options.createOptionCall(contract, 'testnet', trader, terms).args;
  const market = options.optionsAssets('testnet');
  assert.equal(scValToNative(traderScVal), trader);
  assert.deepEqual(request.map.map(field => field.key.value), ['amount','base','expiry','kind','premium','quote','side','strike']);
  assert.deepEqual(scValToNative(request), {
    amount: terms.amount, base: market.base, expiry: BigInt(terms.expiry), kind: ['Put'],
    premium: terms.premium, quote: market.quote, side: ['Buy'], strike: terms.strike,
  });
  assert.notEqual(market.quote, options.optionsAssets('mainnet').quote);
  assert.deepEqual(options.matchOptionsCall(contract, trader, 1, 2).args.map(scValToNative), [trader, 1, 2]);
  assert.deepEqual(options.cancelOptionCall(contract, trader, 3).args.map(scValToNative), [trader, 3]);
});

test('shows whole-order premium, call collateral and rounded-up put collateral exactly', () => {
  assert.equal(options.parseOptionsAmount('2.1000000', 7, 'Size'), terms.amount);
  assert.equal(options.parseOptionsAmount('0.12500000000001', 14, 'Strike'), terms.strike);
  assert.equal(options.formatOptionsAmount(terms.strike, 14), '0.12500000000001');
  assert.throws(() => options.parseOptionsAmount('1.00000001', 7, 'Size'), /decimal places/);
  assert.throws(() => options.parseOptionsAmount('0', 7, 'Size'), /positive/);
  assert.throws(() => options.parseOptionsAmount('9999999999999999999999999999999999999', 14, 'Strike'), /range/);
  assert.deepEqual(options.optionEscrow(terms), { amount: terms.premium, asset: 'USDC' });
  assert.deepEqual(options.optionEscrow({ ...terms, side: 'Sell', kind: 'Call' }), { amount: terms.amount, asset: 'XLM' });
  assert.deepEqual(options.optionEscrow({ ...terms, side: 'Sell' }), { amount: 2_625_001n, asset: 'USDC' });
  assert.equal(options.parseOptionsExpiry('2026-12-19 11:07:06'), Date.UTC(2026, 11, 19, 11, 7, 6) / 1000);
  assert.equal(options.parseOptionsExpiry('2026-02-31 01:00:00'), undefined);
});

test('only different traders with crossing, whole-size orders on the same series can be matched', () => {
  const buy = { ...terms, trader, id: 1, status: 'Open', escrowed: terms.premium };
  const sell = { ...buy, trader: Keypair.random().publicKey(), id: 2, side: 'Sell', premium: buy.premium - 1n };
  assert.equal(options.compatibleOrders(buy, sell, terms.expiry - 1), true);
  for (const incompatible of [
    { trader }, { side: 'Buy' }, { status: 'Cancelled' }, { premium: buy.premium + 1n },
    { amount: buy.amount - 1n }, { strike: buy.strike + 1n }, { kind: 'Call' }, { expiry: buy.expiry + 1 },
  ]) assert.equal(options.compatibleOrders(buy, { ...sell, ...incompatible }, terms.expiry - 1), false);
  assert.equal(options.compatibleOrders(buy, sell, terms.expiry), false);
});

test('expiry lookup selects the consecutive round at or below the cutoff and waits or fails safely', async () => {
  const latest = { id: 6n, timestamp: 600 };
  const read = async id => id >= 3n ? { id, timestamp: Number(id) * 100 } : undefined;
  assert.equal(await options.findOptionsExpiryRound(latest, 400, read), 4n);
  assert.equal(await options.findOptionsExpiryRound(latest, 599, read), 5n);
  await assert.rejects(options.findOptionsExpiryRound(latest, 600, read), /Waiting for Chainlink/);
  await assert.rejects(options.findOptionsExpiryRound(latest, 200, read), /consecutive rounds/);
  await assert.rejects(options.findOptionsExpiryRound(latest, 400, async id => id === 5n ? undefined : read(id)), /consecutive rounds/);
});

test('signed transactions must preserve the reviewed envelope and network', () => {
  function build(id, passphrase = Networks.TESTNET) {
    return new TransactionBuilder(new Account(trader, '1'), { networkPassphrase: passphrase, fee: BASE_FEE })
      .addOperation(new Contract(contract).call('cancel_order', ...options.cancelOptionCall(contract, trader, id).args))
      .setTimebounds(0, 1750000000).build();
  }
  const reviewed = build(1);
  const signed = build(1);
  signed.sign(wallet);
  assert.equal(options.inspectSignedOptionsTransaction(reviewed, signed.toXDR(), 'testnet').source, trader);
  assert.throws(() => options.inspectSignedOptionsTransaction(reviewed, reviewed.toXDR(), 'testnet'), /unsigned/);
  const changed = build(2);
  changed.sign(wallet);
  assert.throws(() => options.inspectSignedOptionsTransaction(reviewed, changed.toXDR(), 'testnet'), /different/);
  assert.throws(() => options.inspectSignedOptionsTransaction(reviewed, signed.toXDR(), 'mainnet'), /different/);
});
