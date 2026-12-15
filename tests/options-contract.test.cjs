const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const { Account, BASE_FEE, Contract, Keypair, Networks, StrKey, TransactionBuilder, scValToNative } = require('@stellar/stellar-sdk');

require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(
  fs.readFileSync(filename, 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
).outputText, filename);

const options = { ...require('../components/options-contract.ts'), ...require('../components/options-model.ts') };
const { optionsDeployment } = require('../components/runtime-config.ts');
const { enabledOptionsSeries } = require('../app/api/options/testnet/discovery.ts');
const { ledgerBook, unitPremium } = require('../components/options-book.ts');
const { formatOptionsQuantity, formatOptionsStrike, formatOptionsTokenAmount, formatOptionsPrice, formatUnitPremium } = require('../components/financial-format.ts');

const wallet = Keypair.random();
const trader = wallet.publicKey();
const contract = StrKey.encodeContract(new Uint8Array(32).fill(7));
const terms = { side: 'Buy', kind: 'Put', expiry: 1_800_000_000, amount: 21_000_000n, strike: 12_500_000_000_001n, premium: 6_000_000n };

test('Testnet position #1 values the actual total premium on both sides, down to quote atoms', () => {
  const position = { amount: 100_0000000n, strike: 12170000000000n, premium: 1_0000000n };
  for (const kind of ['Call', 'Put']) {
    const buyer = options.testnetOptionPayoff({ ...position, kind, side: 'Buy' }, 7);
    const writer = options.testnetOptionPayoff({ ...position, kind, side: 'Sell' }, 7);
    assert.equal(buyer.breakEven.toFixed(4), kind === 'Call' ? '0.1317' : '0.1117');
    assert.equal(buyer.breakEven, writer.breakEven);
    const outcomes = kind === 'Call'
      ? [['0.1100', -10000000n], ['0.1217', -10000000n], ['0.1250', -6700000n], ['0.1317', 0n], ['0.1400', 8300000n], ['0.1500', 18300000n]]
      : [['0.1000', 11700000n], ['0.1117', 0n], ['0.1217', -10000000n], ['0.1500', -10000000n]];
    for (const [price, expected] of outcomes) {
      const index = options.parseOptionsAmount(price, 14, 'Index');
      assert.equal(buyer.pnlAtIndex(index), expected);
      assert.equal(writer.pnlAtIndex(index), -expected);
    }
  }
});

test('both feeds must have a valid observation inside the oracle freshness window', () => {
  const price = { oldest: 1000, newest: 1500, maxAge: 600, value: 12169163843270n };
  assert.equal(options.freshOptionsIndex(price, 1600), price.value);
  for (const index of [undefined, { ...price, oldest: 999 }, { ...price, newest: 1601 },
    { ...price, value: 0n }, { ...price, maxAge: 0 }]) {
    assert.equal(options.freshOptionsIndex(index, 1600), undefined);
  }
});

test('indicative prices preserve the older timestamp and never bypass freshness or invalid data', () => {
  const price = { oldest: 999, newest: 1500, maxAge: 600, value: 11860000000000n };
  assert.deepEqual(options.optionsDisplayPrice(price, 1600), { value: price.value, indicative: true, updated: 999 });
  assert.equal(options.freshOptionsIndex(price, 1600), undefined);
  const writer = options.testnetOptionPayoff({ kind: 'Call', side: 'Sell', amount: 1000000000n,
    strike: 12170000000000n, premium: 10000000n }, 7);
  assert.equal(writer.pnlAtIndex(price.value), 10000000n);
  assert.equal(writer.pnlAtPrice(0.1186), 1);
  for (const invalid of [undefined, { ...price, oldest: 0 }, { ...price, oldest: 1501 },
    { ...price, newest: 1601 }, { ...price, value: 0n }]) {
    assert.equal(options.optionsDisplayPrice(invalid, 1600), undefined);
  }
});

test('Options display separates exact strikes, quantities, reference prices and premiums', () => {
  assert.deepEqual([0.1201, 0.1229, 0.125].map(value => formatOptionsStrike(value, 'XLM')), ['0.1201', '0.1229', '0.1250']);
  assert.equal(formatOptionsStrike(105000, 'BTC'), '105,000');
  assert.equal(formatOptionsStrike(3800.25, 'ETH'), '3,800.25');
  assert.equal(formatOptionsStrike(4250.5, 'XAU'), '4,250.50');
  assert.equal(formatOptionsPrice(0.123609, 'XLM'), '0.1236');
  assert.equal(formatOptionsPrice(4325.8, 'ETH'), '4,325.80');
  assert.equal(formatOptionsQuantity(12500000n), '1.25');
  assert.equal(formatOptionsTokenAmount(36000000n, 'USDC'), '3.60');
  assert.equal(formatOptionsTokenAmount(-1n, 'XLM'), '−0.0000001');
  assert.deepEqual([100, 5, 1, 0.25, 0.035, 0.0036, 0.000125, 1e-10].map(formatUnitPremium),
    ['100.00', '5.00', '1.00', '0.25', '0.035', '0.0036', '0.000125', '0.0000000001']);
});

test('best levels group exact unit prices across whole orders before display rounding', () => {
  const maker = (id, side, amount, premium) => ({ ...terms, id, status: 'Open', side, amount, premium });
  const orders = [
    maker(5, 'Sell', 2000_0000000n, 8_0000000n),
    maker(4, 'Sell', 1000_0000000n, 3_6000000n),
    maker(3, 'Sell', 500_0000000n, 1_8000000n),
    maker(2, 'Buy', 9_0000000n, 270000n),
    maker(1, 'Buy', 1_0000000n, 30000n),
    maker(6, 'Buy', 1000_0000000n, 2_9999999n),
    maker(7, 'Sell', 0n, 1n),
    maker(8, 'Sell', 1n, 0n),
    { ...maker(9, 'Buy', 1n, 1n), status: 'Matched' },
    { ...maker(10, 'Buy', 1n, 1n), status: 'Cancelled' },
    { ...maker(11, 'Buy', 1n, 1n), expiry: terms.expiry + 1 },
    { ...maker(12, 'Buy', 1n, 1n), kind: 'Call' },
  ];
  const { bid, ask } = ledgerBook(orders, terms.expiry, terms.expiry - 1).get(terms.strike).Put;
  assert.deepEqual(bid.map(order => order.id), [1, 2]);
  assert.deepEqual(ask.map(order => order.id), [3, 4]);
  const askSize = ask.reduce((size, order) => size + order.amount, 0n);
  assert.equal(askSize, 1500_0000000n);
  assert.equal(formatOptionsQuantity(askSize, 7), '1,500');
  assert.equal(formatOptionsStrike(terms.strike, 'XLM'), '0.12500000000001');
  assert.equal(unitPremium(ask[0], 7, 7), 0.0036);
  assert.equal(unitPremium(ask[0], 7, 6), 0.036);
  assert.equal(formatUnitPremium(unitPremium(ask[0], 7, 7)), '0.0036');
  assert.equal(formatUnitPremium(0.0001), '0.0001');
  assert.equal(ledgerBook(orders, terms.expiry, terms.expiry).size, 0);
});

test('Testnet payoff uses the whole-order premium and the settlement asset for calls and puts', () => {
  const multiUnit = { amount: 10_000_000_000n, strike: 20_000_000_000_000n, premium: 10_000_000_000n };
  for (const [kind, below, above] of [['Call', -1000, -950], ['Put', -950, -1000]]) {
    for (const side of ['Buy', 'Sell']) {
      const payoff = options.testnetOptionPayoff({ ...multiUnit, kind, side }, 7);
      const direction = side === 'Buy' ? 1 : -1;
      assert.equal(payoff.pnlAtPrice(0.15), direction * below);
      assert.equal(payoff.pnlAtPrice(0.25), direction * above);
      assert.equal(payoff.breakEven?.toFixed(4), kind === 'Call' ? '1.2000' : undefined);
      assert.equal(payoff.maxProfit, side === 'Sell' ? 1000 : kind === 'Call' ? Infinity : 0);
      assert.equal(payoff.maxLoss, side === 'Buy' ? 1000 : kind === 'Call' ? Infinity : 0);
    }
  }
  const put = options.testnetOptionPayoff({ ...multiUnit, kind: 'Put', side: 'Buy', premium: 500_000_000n }, 7);
  assert.equal(put.breakEven, 0.15);
  assert.equal(put.maxProfit.toFixed(1), '150.0');
  assert.equal(put.pnlAtPrice(0.1).toFixed(7), '50.0000000');
  assert.equal(put.pnlAtPrice(0.25).toFixed(7), '-50.0000000');
  const fractionalCall = options.testnetOptionPayoff({ amount: 3n, strike: options.PRICE_SCALE, premium: 1n, kind: 'Call', side: 'Buy' }, 7);
  assert.equal(fractionalCall.breakEven, 1.5);
  assert.equal(fractionalCall.pnlAtPrice(1.49), -0.0000001);
  assert.equal(fractionalCall.pnlAtPrice(1.5), 0.00000005);
});

test('options deployment is independent per network and expiry configuration is optional', (t) => {
  const testId = 'NEXT_PUBLIC_OPTIONS_TESTNET_CONTRACT_ID';
  const mainId = 'NEXT_PUBLIC_OPTIONS_MAINNET_CONTRACT_ID';
  const expiry = 'NEXT_PUBLIC_OPTIONS_MAINNET_EXPIRIES';
  for (const key of [testId, mainId, expiry]) {
    const original = process.env[key];
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    delete process.env[key];
  }
  process.env[testId] = ' ' + contract + ' ';
  assert.deepEqual(optionsDeployment('testnet'), { contractId: contract, expiries: [] });
  assert.equal(optionsDeployment('mainnet'), undefined);
  process.env[expiry] = '1800000001, missing, 1800000000, 1800000000, -5';
  process.env[mainId] = contract;
  assert.deepEqual(optionsDeployment('mainnet').expiries, [1800000000, 1800000001]);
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

test('Testnet reduces historical and recent admin updates by event order and ordered pair', () => {
  const pair = options.optionsAssets('testnet');
  const reverse = { base: pair.quote, quote: pair.base };
  const first = 1796860800;
  const second = 1797292800;
  const events = [
    { id: '900-2', ...pair, enabled: false, expiry: first },
    { id: '500-0', ...pair, enabled: true },
    { id: '600-0', ...pair, enabled: true, expiry: first },
    { id: '900-1', ...pair, enabled: true, expiry: first },
    { id: '700-0', ...pair, enabled: true, expiry: second },
    { id: '600-0', ...reverse, enabled: true },
    { id: '800-0', ...reverse, enabled: true, expiry: first },
    { id: '950-0', ...reverse, enabled: false },
  ];
  assert.deepEqual(enabledOptionsSeries(events, first - 1), [{ ...pair, expiries: [second] }]);
  assert.deepEqual(enabledOptionsSeries(events, second), [{ ...pair, expiries: [] }]);
  const alternate = options.createOptionCall(contract, 'testnet', trader, { ...terms, expiry: second }, reverse).args[1];
  assert.equal(alternate.map.find(field => field.key.value === 'expiry').val.type, 'scvU64');
  assert.deepEqual(scValToNative(alternate), { ...scValToNative(alternate), ...reverse, expiry: BigInt(second) });
});

test('shows whole-order premium, call collateral and rounded-up put collateral exactly', () => {
  assert.equal(options.parseOptionsAmount('2.1000000', 7, 'Size'), terms.amount);
  assert.equal(options.parseOptionsAmount('0.12500000000001', 14, 'Strike'), terms.strike);
  assert.equal(options.formatOptionsAmount(terms.strike, 14), '0.12500000000001');
  assert.equal(options.formatOptionsAmountDisplay(12_311_007_663_875n, 14), '0.1231');
  assert.equal(options.formatOptionsAmountDisplay(1_100_000n), '0.1100');
  assert.equal(options.formatOptionsAmountDisplay(9_999_500n), '1.0000');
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
