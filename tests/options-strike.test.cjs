const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

require.extensions['.ts'] = (module, path) => module._compile(ts.transpileModule(
  fs.readFileSync(path, 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText, path);

const {
  CURRENT_USER,
  createInitialMarketState,
  marketConfigs,
  recommendedStrike,
  submitOptionOrder,
  validateOptionStrike,
} = require('../components/options-market.ts');

test('drafts use the current price when it is a supported strike', () => {
  assert.equal(recommendedStrike(marketConfigs['XLM-USDC']), 0.2502);
  assert.equal(recommendedStrike(marketConfigs['BTC-USDC']), 112480.35);
  assert.equal(recommendedStrike(marketConfigs['ETH-USDC']), 4325.8);
  assert.equal(recommendedStrike({ ...marketConfigs['XLM-USDC'], currentPrice: 0.25022 }), 0.25);
});

test('editable strikes respect the configured range and precision', () => {
  const xlm = marketConfigs['XLM-USDC'];
  assert.equal(validateOptionStrike(xlm, 0.2555), '');
  assert.match(validateOptionStrike(xlm, 0.17), /between 0\.1800 and 0\.3200 USDC/);
  assert.match(validateOptionStrike(xlm, 0.33), /between 0\.1800 and 0\.3200 USDC/);
  assert.match(validateOptionStrike(xlm, 0.25555), /up to 4 decimal places/);
  assert.match(validateOptionStrike(xlm, 0), /greater than zero/);
});

test('order submission rejects invalid strikes and retains valid custom strikes', t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-10-01T00:00:00Z'));
  const state = createInitialMarketState();
  const draft = {
    pairId: 'XLM-USDC',
    optionSide: 'call',
    orderSide: 'buy',
    strike: 0.25555,
    expirationId: '30-oct',
    limitPremium: 0.01,
    quantity: 1,
    orderExpiryId: '1h',
    intent: 'limit',
  };
  const invalid = submitOptionOrder(state, draft, { USDC: 1000, XLM: 1000 });
  assert.equal(invalid.ok, false);
  assert.match(invalid.message, /up to 4 decimal places/);

  const valid = submitOptionOrder(state, { ...draft, strike: 0.2555 }, { USDC: 1000, XLM: 1000 });
  assert.equal(valid.ok, true);
  assert.equal(valid.state.orders.find(order => order.id === valid.orderId).strike, 0.2555);
});

test('GTC keeps a Mainnet preview order open until the trading cutoff', t => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 9, 1));
  const result = submitOptionOrder(createInitialMarketState(), {
    pairId: 'XLM-USDC', optionSide: 'call', orderSide: 'buy', strike: 0.2555,
    expirationId: '30-oct', limitPremium: 0.01, quantity: 1, orderExpiryId: 'gtc', intent: 'limit',
  });
  const order = result.state.orders.find(order => order.id === result.orderId);
  assert.equal(order.status, 'open');
  assert.equal(order.expiresAt, Date.UTC(2026, 9, 30, 15));
});

test('a Mainnet preview fill targets the inspected order and rejects stale or self-owned terms', t => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 9, 1));
  const state = createInitialMarketState();
  const maker = state.orders.find(order => order.owner !== CURRENT_USER && order.orderSide === 'sell'
    && order.pairId === 'XLM-USDC' && order.expirationId === '30-oct' && order.status === 'open');
  const draft = {
    pairId: maker.pairId, optionSide: maker.optionSide, orderSide: 'buy', strike: maker.strike,
    expirationId: maker.expirationId, limitPremium: maker.limitPremium, quantity: maker.remainingQuantity,
    orderExpiryId: '1h', intent: 'take', targetOrderId: maker.id,
  };
  const earlier = { ...maker, id: 'earlier', createdAt: maker.createdAt - 1000 };
  const book = { ...state, orders: [earlier, maker] };
  const fill = submitOptionOrder(book, draft);
  assert.equal(fill.filledQuantity, maker.remainingQuantity);
  assert.equal(fill.state.fills.at(-1).makerOrderId, maker.id);
  for (const changedMaker of [
    { ...maker, remainingQuantity: maker.remainingQuantity + 1 },
    { ...maker, owner: CURRENT_USER },
    { ...maker, strike: maker.strike + 0.0001 },
  ]) {
    const result = submitOptionOrder({ ...book, orders: [earlier, changedMaker] }, draft);
    assert.equal(result.ok, false);
    assert.equal(result.filledQuantity, 0);
  }
});
