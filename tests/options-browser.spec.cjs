const { test, expect } = require('@playwright/test');
const {
  Address, Asset, Keypair, Networks, SorobanDataBuilder, StrKey, TransactionBuilder,
  nativeToScVal, scValToNative, xdr,
} = require('@stellar/stellar-sdk');
const { installSpotTestWallet } = require('./helpers/spot-wallet.cjs');
const { circleTestnetUsdc } = require('../components/spot-verified-assets.json');

const contract = fill => StrKey.encodeContract(new Uint8Array(32).fill(fill));
const options = process.env.OPTIONS_TEST_CONTRACT_ID || contract(7);
const oracle = contract(8);
const proxy = contract(9);
const issuer = circleTestnetUsdc.issuer;
const mainnetIssuer = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const base = Asset.native().contractId(Networks.TESTNET);
const quote = new Asset('USDC', issuer).contractId(Networks.TESTNET);
const symbol = xdr.ScVal.scvSymbol;
const addr = value => Address.fromString(value).toScVal();
const tag = (name, ...args) => xdr.ScVal.scvVec([symbol(name), ...args]);
const u64 = value => nativeToScVal(BigInt(value), { type: 'u64' });
const amount = value => nativeToScVal(value, { type: 'i128' });
const u32 = xdr.ScVal.scvU32;
const bool = xdr.ScVal.scvBool;
const map = fields => xdr.ScVal.scvMap(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))
  .map(([key, val]) => new xdr.ScMapEntry({ key: symbol(key), val })));
const instance = entries => xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
  executable: xdr.ContractExecutable.contractExecutableWasm(new Uint8Array(32).fill(1)),
  storage: entries.map(([key, val]) => new xdr.ScMapEntry({ key, val })),
}));

test.use({ hasTouch: true });

async function expectThemeColor(locator, property, token) {
  await expect.poll(() => locator.evaluate((element, [property, token]) => {
    const styles = getComputedStyle(element);
    const color = document.createElement('canvas').getContext('2d');
    color.fillStyle = styles.getPropertyValue(token).trim();
    const expected = color.fillStyle;
    color.fillStyle = styles.getPropertyValue(property);
    return color.fillStyle === expected;
  }, [property, token])).toBe(true);
}

test('the shared Options UI submits and manages exact Testnet orders through Blux and Stellar', async ({ page, context }) => {
  page.setDefaultTimeout(8_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const trader = Keypair.random();
  const address = await installSpotTestWallet(context, trader, { signingNetwork: Networks.TESTNET });
  const writer = Keypair.random().publicKey();
  const fixtureErrors = [];
  const clientErrors = [];
  page.on('pageerror', error => clientErrors.push(error.message));
  const firstExpiry = Date.UTC(2026, 11, 10) / 1000;
  const expiry = Date.UTC(2026, 11, 15) / 1000;
  let chainTime = firstExpiry - 300;
  await page.clock.setFixedTime(new Date(chainTime * 1000));
  let nextOrder = 0;
  let nextPosition = 0;
  let seqNum = 1000n;
  const submissions = [];
  const simulations = [];
  const captured = new Set();
  const confirmed = new Map();
  const series = { amount: amount(20_000_001n), base: addr(base), quote: addr(quote), expiry: u64(expiry), kind: tag('Call'), strike: amount(15_000_000_000_001n), premium: amount(1_000_001n) };
  const orders = new Map();
  const positions = new Map();
  let expectedAmount = 20_000_001n;
  let expectedPremium = 1_000_001n;
  let expectedStrike = 15_000_000_000_001n;
  let expectedSide = 'Buy';
  let expiryReadError = false;
  let enabledExpiries = [firstExpiry, expiry];
  let catalogReadGate;
  let priceReadGate;
  let indexValue = 12000000000000n;
  let observationAge = 0;
  let roundAvailable = false;
  let marketReadGate;
  function holdMarketRead() {
    let release;
    marketReadGate = new Promise(resolve => { release = resolve; });
    return () => { marketReadGate = undefined; release(); };
  }
  let firstOrderHash;
  let releaseConfirmation;
  const firstConfirmation = new Promise(resolve => { releaseConfirmation = resolve; });

  const baseAsset = { id: 'testnet:native', network: 'testnet', kind: 'native', code: 'XLM', name: 'Stellar Lumens', icon: '/tokens/stellar/xlm.jpg' };
  const quoteAsset = { id: 'testnet:usdc', network: 'testnet', kind: 'classic', code: 'USDC', issuer, name: 'USD Coin' };
  await page.route('**/api/options/testnet', async route => {
    await catalogReadGate;
    return route.fulfill(expiryReadError ? {
      status: 502, json: { error: 'Testnet event index unavailable.' },
    } : { json: { contractId: options, now: chainTime, pairs: [{
      base, quote, baseAsset, quoteAsset, expiries: enabledExpiries.filter(value => value > chainTime),
    }, {
      base: quote, quote: base, baseAsset: quoteAsset, quoteAsset: baseAsset,
      expiries: [expiry, expiry + 3600].filter(value => value > chainTime),
    }] } });
  });

  function expectCreateTerms(args) {
    expect(args[0]).toBe(address);
    expect(args[1]).toEqual({ amount: expectedAmount, base, expiry: BigInt(expiry), kind: ['Call'],
      premium: expectedPremium, quote, side: [expectedSide], strike: expectedStrike });
  }

  await page.route('https://api.blux.cc/**', route => {
    const path = new URL(route.request().url()).pathname;
    const result = path === '/auth/validate' ? { privacy_policy: '', terms: '', socials: [] }
      : path === '/auth' ? { challenge: 'lumix-options-fixture:' + address, network_passphrase: Networks.TESTNET }
      : path === '/auth/code' ? 'lumix-options-fixture-session'
      : path === '/users' ? { auth_method: 'wallet', auth_value: 'Freighter', public_key: address, wallet: address } : undefined;
    return route.fulfill({ status: result === undefined ? 404 : 200, json: { status: result === undefined ? 404 : 200, message: 'Fixture', result } });
  });
  await page.route(/^https:\/\/horizon(-testnet)?\.stellar\.org\//, route => route.fulfill({ json: {
    account_id: address, id: address, sequence: String(seqNum), subentry_count: 1,
    balances: [
      { asset_type: 'native', balance: '1000', selling_liabilities: '0', buying_liabilities: '0' },
      { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: route.request().url().includes('testnet') ? issuer : mainnetIssuer, balance: '1000', limit: '10000', selling_liabilities: '0', buying_liabilities: '0', is_authorized: true },
    ],
  } }));
  const sorobanData = new SorobanDataBuilder().build().toXDR('base64');

  function stored(contractId, key) {
    if (key.type === 'scvLedgerKeyContractInstance') {
      if (contractId === oracle) return instance([[tag('ChainlinkProxy'), addr(proxy)],
        [tag('Config'), map({ paused: bool(false), max_age: u64(600), on_hours: bool(true) })]]);
      expect(contractId).toBe(options);
      return instance([
        [tag('Config'), map({ admin: addr(address), oracle: addr(oracle), paused: bool(false) })],
        [tag('ChainlinkEnabled'), bool(true)], [tag('NextOrder'), u32(nextOrder)], [tag('NextPosition'), u32(nextPosition)],
      ]);
    }
    const [variant, arg, , timestamp] = scValToNative(key);
    if (variant === 'Pair') return bool(true);
    if (variant === 'Expiry') return bool(enabledExpiries.includes(Number(timestamp)));
    if (variant === 'Order' && orders.has(arg)) return map(orders.get(arg));
    if (variant === 'Position' && positions.has(arg)) return map(positions.get(arg));
    if (variant === 'ChainlinkAt' && captured.has(arg)) return map({ price: amount(1n), round_id: u64(1), timestamp: u64(expiry) });
    if (variant === 'ChainlinkFeed') return map({ data_id: xdr.ScVal.scvBytes(new Uint8Array(32).fill(arg === base ? 1 : 2)), max_age: u64(90_000) });
  }

  await page.route('https://soroban-testnet.stellar.org/**', async route => {
    const request = route.request().postDataJSON();
    let result;
    try {
      switch (request.method) {
        case 'getNetwork':
          result = { passphrase: Networks.TESTNET, protocolVersion: '30' }; break;
        case 'getLatestLedger':
          result = { sequence: 100, closeTime: String(chainTime), protocolVersion: '30', headerXdr: 'unused' }; break;
        case 'getHealth':
          await marketReadGate;
          result = { status: 'healthy', latestLedger: 100, oldestLedger: 1, ledgerRetentionWindow: 100, latestLedgerCloseTime: String(chainTime) }; break;
        case 'getLedgerEntries': {
          const entries = [];
          for (const key of request.params.keys) {
            const decoded = xdr.LedgerKey.fromXDR(key, 'base64');
            let entry;
            if (decoded.type === 'account') {
              entry = xdr.LedgerEntryData.account(new xdr.AccountEntry({
                accountId: trader.xdrPublicKey(), balance: 10_000_000_000n, seqNum, numSubEntries: 1,
                inflationDest: null, flags: 0, homeDomain: '', thresholds: new Uint8Array([1,1,1,1]), signers: [], ext: xdr.AccountEntryExt.v0(),
              }));
            } else {
              const data = decoded.contractData;
              const val = stored(Address.fromScAddress(data.contract).toString(), data.key);
              if (!val) continue;
              entry = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
                ext: xdr.ExtensionPoint.v0(), contract: data.contract, key: data.key, durability: data.durability, val,
              }));
            }
            entries.push({ key, xdr: entry.toXDR('base64'), lastModifiedLedgerSeq: 100, liveUntilLedgerSeq: 99999 });
          }
          result = { entries, latestLedger: 100 }; break;
        }
        case 'getEvents':
          result = { events: [{ type: 'contract', ledger: 100, id: '429496729600-1', contractId: options, txHash: 'a'.repeat(64),
            topic: [symbol('orders_matched').toXDR('base64')], value: map({ position_id: u32(1) }).toXDR('base64') }], latestLedger: 100 };
          break;
        case 'simulateTransaction': {
          const tx = TransactionBuilder.fromXDR(request.params.transaction, Networks.TESTNET);
          const call = tx.operations[0].func.invokeContract;
          const method = call.functionName.toString();
          let value = xdr.ScVal.scvVoid();
          if (method === 'create_order') {
            expect(tx.signatures).toHaveLength(0);
            expectCreateTerms(call.args.map(scValToNative));
            expect(call.args[1].map.find(entry => scValToNative(entry.key) === 'expiry').val.type).toBe('scvU64');
            simulations.push(method);
          }
          if (method === 'is_expiry_supported') value = bool(enabledExpiries.includes(Number(scValToNative(call.args[2]))));
          if (method === 'chainlink_latest') {
            await priceReadGate;
            value = map({
              price: amount(scValToNative(call.args[0]) === base ? indexValue : 100_000_000_000_000n),
              round_id: u64(1), timestamp: u64(chainTime - observationAge),
            });
          }
          if (method === 'latest_round') value = map({ round_id: u64(2), timestamp: u64(expiry + (roundAvailable ? 1 : 0)) });
          if (method === 'get_round') value = map({ round_id: u64(1), timestamp: u64(expiry - 1) });
          result = { latestLedger: 100, transactionData: sorobanData, minResourceFee: '1000', events: [], results: [{ auth: [], xdr: value.toXDR('base64') }] };
          break;
        }
        case 'sendTransaction': {
          const tx = TransactionBuilder.fromXDR(request.params.transaction, Networks.TESTNET);
          expect(tx.source).toBe(address);
          expect(tx.signatures).toHaveLength(1);
          seqNum = BigInt(tx.sequence);
          const call = tx.operations[0].func.invokeContract;
          const method = call.functionName.toString();
          const target = Address.fromScAddress(call.contractAddress).toString();
          expect(target).toBe(method === 'capture_chainlink_at' ? oracle : options);
          const args = call.args.map(scValToNative);
          let confirmedId;
          if (method === 'create_order') {
            expectCreateTerms(args);
            const id = ++nextOrder;
            confirmedId = id;
            orders.set(id, { ...series, id: u32(id), trader: addr(address), side: tag(expectedSide), status: tag('Open'),
              escrowed: expectedSide === 'Buy' ? series.premium : series.amount });
          } else if (method === 'cancel_order') {
            expect(args).toEqual([address, 2]); orders.get(2).status = tag('Cancelled');
          } else if (method === 'match_orders') {
            const buying = nextPosition === 0;
            expect(args).toEqual(buying ? [address, 1, 3] : [address, 4, 5]);
            const maker = orders.get(args[1]);
            const counter = orders.get(args[2]);
            maker.status = counter.status = tag('Matched');
            confirmedId = ++nextPosition;
            maker.position_id = counter.position_id = u32(confirmedId);
            positions.set(confirmedId, { ...series, id: u32(confirmedId), buyer: buying ? counter.trader : maker.trader,
              collateral: series.amount, seller: buying ? maker.trader : counter.trader, status: tag('Open'),
              buyer_payout: amount(0n), seller_payout: amount(0n), settlement_price: amount(0n) });
          } else if (method === 'capture_chainlink_at') {
            expect(args.slice(1)).toEqual([BigInt(expiry), 1n]); captured.add(args[0]);
          } else if (method === 'settle') {
            expect(args).toEqual([1]); expect(captured).toEqual(new Set([base, quote]));
            Object.assign(positions.get(1), { status: tag('Settled'), buyer_payout: amount(1_200_000n),
              seller_payout: amount(18_800_000n), settlement_price: amount(18_000_000_000_000n) });
          } else throw new Error('Unexpected signed method ' + method);
          submissions.push(method);
          const hash = Buffer.from(tx.hash()).toString('hex');
          if (method === 'create_order') firstOrderHash ??= hash;
          confirmed.set(hash, confirmedId);
          result = { hash, status: 'PENDING', latestLedger: 100, latestLedgerCloseTime: String(chainTime) };
          break;
        }
        case 'getTransaction': {
          expect(confirmed.has(request.params.hash)).toBe(true);
          if (request.params.hash === firstOrderHash) await firstConfirmation;
          const id = confirmed.get(request.params.hash);
          const resultMetaXdr = id === undefined ? undefined : xdr.TransactionMeta.v3(new xdr.TransactionMetaV3({
            ext: xdr.ExtensionPoint.v0(), txChangesBefore: [], operations: [], txChangesAfter: [],
            sorobanMeta: new xdr.SorobanTransactionMeta({ ext: xdr.SorobanTransactionMetaExt.v0(), events: [],
              returnValue: u32(id), diagnosticEvents: [] }),
          })).toXDR('base64');
          result = { status: 'SUCCESS', txHash: request.params.hash, ledger: 100, resultMetaXdr }; break;
        }
        default: throw new Error('Unmocked options RPC ' + request.method);
      }
      return route.fulfill({ json: { jsonrpc: '2.0', id: request.id, result } });
    } catch (error) {
      fixtureErrors.push(String(error));
      return route.fulfill({ json: { jsonrpc: '2.0', id: request.id, error: { code: -32603, message: String(error) } } });
    }
  });
  await page.route('https://mainnet.sorobanrpc.com/**', route => {
    fixtureErrors.push('Mainnet RPC was contacted by the Options page.');
    return route.abort();
  });

  await page.addInitScript(() => {
    window.drawerTransitions = [];
    window.themeTransitions = [];
    const startViewTransition = document.startViewTransition.bind(document);
    document.startViewTransition = callback => {
      const transition = startViewTransition(callback);
      void transition.ready.then(() => {
        const root = document.documentElement;
        window.themeTransitions.push([root.dataset.theme, getComputedStyle(root, '::view-transition-group(root)').animationDuration]);
      }, () => {});
      return transition;
    };
    document.addEventListener('transitionrun', event => {
      if (event.target.matches('.option-detail-drawer, .option-drawer-scrim') &&
        event.target.parentElement.dataset.entered === 'true') {
        window.drawerTransitions.push(event.propertyName);
      }
    });
  });
  await page.goto('/options');
  const checkEntry = async () => {
    await expect.poll(() => page.evaluate(() => window.drawerTransitions.sort())).toEqual(['opacity', 'transform']);
    await page.evaluate(() => { window.drawerTransitions = []; });
  };
  const mainnet = page.getByRole('heading', { name: 'Options', exact: true }).or(page.getByRole('heading', { name: 'Coming soon' }));
  await expect(mainnet).toBeVisible();
  const mainnetHeading = await mainnet.textContent();
  await expect(page.getByRole('button', { name: 'Mainnet. Switch to Testnet' })).toBeEnabled();
  await page.getByRole('button', { name: 'Switch to light mode' }).click();
  await expect.poll(() => page.evaluate(() => window.themeTransitions)).toEqual([['light', '0.15s']]);
  const firstCatalog = Promise.withResolvers();
  const firstPrice = Promise.withResolvers();
  catalogReadGate = firstCatalog.promise;
  priceReadGate = firstPrice.promise;
  const releaseInitialBook = holdMarketRead();
  nextOrder = 1;
  orders.set(1, { ...series, expiry: u64(firstExpiry), id: u32(1), trader: addr(writer), side: tag('Sell'), status: tag('Open'), escrowed: series.amount });
  await page.getByRole('button', { name: 'Mainnet. Switch to Testnet' }).click();
  await expect(page.locator('.header-network-switch')).toHaveText('Testnet');
  const countdownLoading = page.locator('.options-countdown-loading');
  const expiryLoading = page.locator('.options-expiry-dates-loading');
  const priceLoading = page.locator('.options-price-loading');
  for (const field of [countdownLoading, expiryLoading, priceLoading]) {
    await expect(field).toHaveAttribute('aria-busy', 'true');
    await expect(field.locator('.trade-skeleton').first()).toBeVisible();
    expect((await field.locator('.trade-skeleton').first().boundingBox()).width).toBeGreaterThan(20);
  }
  await expect(expiryLoading.locator('.trade-skeleton')).toHaveCount(1);
  firstCatalog.resolve();
  await expect(page.getByRole('heading', { name: 'XLM / USDC options chain' })).toBeVisible();
  await expect(countdownLoading).toHaveAttribute('data-loading', 'false');
  await expect(expiryLoading.getByRole('radio', { name: '10 Dec' })).toBeChecked();
  await expect(priceLoading).toHaveAttribute('aria-busy', 'true');
  const desktopBook = page.locator('.options-desktop-chain .options-chain-table-stack');
  const placeholders = desktopBook.locator('.options-chain-skeleton');
  const resultRows = desktopBook.locator('.options-chain-results tbody');
  await expect(desktopBook.getByRole('columnheader', { name: 'Calls', exact: true })).toBeVisible();
  await expect(desktopBook.getByRole('columnheader', { name: /Strike/ })).toBeVisible();
  await expect(desktopBook.getByRole('columnheader', { name: 'Puts', exact: true })).toBeVisible();
  await expect(desktopBook.getByRole('table')).toHaveAttribute('aria-busy', 'true');
  await expect(placeholders.locator('tbody tr')).toHaveCount(5);
  await expect(placeholders).toBeVisible();
  await expect(placeholders.locator('button')).toHaveCount(0);
  await expect(resultRows).toBeEmpty();
  const skeletonBars = placeholders.locator('tbody tr').first().locator('.trade-skeleton');
  const shimmer = await skeletonBars.evaluateAll(bars => bars.map(bar => {
    const style = getComputedStyle(bar);
    return [style.backgroundImage, style.animationDuration];
  }));
  const before = await skeletonBars.evaluateAll(bars => bars.map(bar => getComputedStyle(bar).backgroundPosition));
  await expect.poll(() => skeletonBars.evaluateAll((bars, positions) =>
    bars.every((bar, index) => getComputedStyle(bar).backgroundPosition !== positions[index]), before
  )).toBe(true);
  expect(shimmer).toHaveLength(9);
  expect(new Set(shimmer.map(row => JSON.stringify(row))).size).toBe(1);
  expect(shimmer[0][0]).toMatch(/linear-gradient.*20%.*50%.*80%/);
  expect(shimmer[0][1]).toBe('1.4s');
  firstPrice.resolve();
  await expect(priceLoading).toHaveText('XLM - 0.1200 USDC');
  await expect(priceLoading).toHaveAttribute('data-loading', 'false');
  await expect(placeholders).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileBook = page.locator('.options-mobile-table-wrap .options-chain-table-stack');
  await expect(mobileBook.getByRole('columnheader', { name: 'Strike' })).toBeVisible();
  await expect(mobileBook.locator('.options-chain-skeleton tbody tr').first()).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(mobileBook.locator('.trade-skeleton').first()).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 1280, height: 800 });
  const loadingSize = await desktopBook.evaluate(stack => {
    const height = stack.getBoundingClientRect().height;
    window.optionsHandoffHeight = null;
    stack.addEventListener('transitionrun', event => {
      if (event.propertyName === 'opacity' && event.target.matches('.options-chain-skeleton')) {
        window.optionsHandoffHeight = stack.getBoundingClientRect().height;
      }
    });
    return { height, rowHeight: stack.querySelector('.options-chain-skeleton tbody tr').getBoundingClientRect().height };
  });
  releaseInitialBook();
  const initialQuote = resultRows.getByRole('button', { name: /Buy Call at 0\.15000000000001 strike for / });
  await expect(initialQuote).toHaveText('0.05000005');
  await expect.poll(() => page.evaluate(() => window.optionsHandoffHeight)).toBeCloseTo(loadingSize.height, 0);
  expect((await initialQuote.locator('xpath=ancestor::tr').boundingBox()).height).toBeCloseTo(loadingSize.rowHeight, 0);
  await expect(placeholders).toBeHidden();

  const refocus = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const releaseRefresh = holdMarketRead();
  const refreshedCatalog = Promise.withResolvers();
  const refreshedPrice = Promise.withResolvers();
  catalogReadGate = refreshedCatalog.promise;
  priceReadGate = refreshedPrice.promise;
  const refreshRead = page.waitForRequest(request => request.url().includes('soroban-testnet.stellar.org') && request.postDataJSON()?.method === 'getHealth');
  orders.get(1).premium = amount(3_000_000n);
  await refocus();
  await expect(expiryLoading.getByRole('radio', { name: '10 Dec' })).toBeChecked();
  await expect(countdownLoading).toHaveAttribute('data-loading', 'false');
  refreshedCatalog.resolve();
  await refreshRead;
  await expect(priceLoading).toHaveText('XLM - 0.1200 USDC');
  await expect(priceLoading).toHaveAttribute('data-loading', 'false');
  await expect(initialQuote).toHaveText('0.05000005');
  await expect(placeholders).toBeHidden();
  releaseRefresh();
  refreshedPrice.resolve();
  await expect(initialQuote).toHaveText('0.14999999');
  await expect(placeholders).toBeHidden();
  orders.clear();
  nextOrder = 0;
  await refocus();
  await expect(resultRows).toBeEmpty();
  await expect(placeholders).toBeHidden();
  await expect.poll(() => desktopBook.evaluate(stack => {
    const header = stack.querySelector('.options-chain-results thead');
    return Math.abs(stack.getBoundingClientRect().height - header.getBoundingClientRect().height);
  })).toBeLessThan(1);

  await expect(page.getByText('XLM - 0.1200 USDC', { exact: true })).toBeVisible();
  const pair = page.getByRole('button', { name: 'Underlying market: XLM / USDC' });
  await expect(pair.locator('img')).toHaveAttribute('src', /xlm/i);
  await pair.click();
  await expect(page.getByRole('option', { name: 'XLM / USDC' }).locator('img')).toHaveAttribute('src', /xlm/i);
  await page.getByRole('option', { name: 'XLM / USDC' }).click();
  await pair.click();
  await page.getByRole('option', { name: 'USDC / XLM' }).click();
  await expect(page.getByRole('heading', { name: 'USDC / XLM options chain' })).toBeVisible();
  await expect(desktopBook).toHaveAttribute('data-chain-loading', 'false');
  await expect(resultRows).toBeEmpty();
  await expect(placeholders).toBeHidden();
  await expect(page.getByRole('radiogroup', { name: 'Option expiration date', exact: true }).getByRole('radio'))
    .toHaveText(['15 Dec 00:00:00 UTC', '15 Dec 01:00:00 UTC']);
  await page.getByRole('button', { name: 'Underlying market: USDC / XLM' }).click();
  await page.getByRole('option', { name: 'XLM / USDC' }).click();
  await expect(page.getByRole('heading', { name: 'XLM / USDC options chain' })).toBeVisible();
  await expect(page.getByText('No open orders for this expiry.')).toHaveCount(0);
  await expect(page.locator('.options-chain-heading').locator('p')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).last().click();
  await page.getByRole('button', { name: /Freighter/ }).click();
  const approve = () => page.getByRole('button', { name: 'Approve test wallet request', exact: true }).click();
  await approve();
  await expect(page.getByRole('button', { name: 'Connect wallet', exact: true })).toHaveCount(0);
  // Restoring on Mainnet used to tag the Testnet wallet session as Mainnet.
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(await page.evaluate(() => window.themeTransitions)).toEqual([]);
  const drawerCatalog = Promise.withResolvers();
  catalogReadGate = drawerCatalog.promise;
  await page.getByRole('button', { name: 'Mainnet. Switch to Testnet' }).click();
  await expect(page.getByRole('button', { name: 'Connect wallet', exact: true })).toHaveCount(0);

  const pageExpiries = page.getByRole('radiogroup', { name: 'Option expiration date', exact: true });
  const ticket = page.locator('.option-detail-drawer');
  const drawerDesign = () => ticket.evaluate(drawer => {
    const styles = selector => getComputedStyle(drawer.querySelector(selector));
    return {
      width: drawer.offsetWidth,
      background: getComputedStyle(drawer).backgroundColor,
      heading: styles('#option-detail-title').font,
      selectedQuoteBackground: styles('.option-selected-quote').backgroundColor,
      selectedQuotePadding: styles('.option-selected-quote').padding,
      sizeControlHeight: styles('.option-contract-counter').height,
      footerTop: drawer.querySelector('footer').getBoundingClientRect().top,
      submitHeight: styles('footer button').height,
      submitFont: styles('footer button').font,
      submitColor: styles('footer button').backgroundColor,
    };
  });
  const selectDate = ticket.locator('.testnet-expiry-control > button');
  const timeInForce = ticket.getByRole('button', { name: /^Time in Force:/ });
  const drawerFeedback = ticket.locator('.option-inline-feedback');
  const pageFeedback = page.locator('.testnet-options > .option-inline-feedback');
  const checkFeedback = async (alert, tone, color, title) => {
    await expect(alert).toHaveAttribute('data-tone', tone);
    await expect(alert.locator('svg')).toHaveCount(1);
    await expect(alert.locator('.trade-alert-mark')).toHaveCount(0);
    await expect(alert.locator('strong')).toHaveText(title);
    await expect(alert.locator('strong')).toHaveCSS('font-weight', '600');
    await expect(alert.locator('strong + p')).not.toBeEmpty();
    await expectThemeColor(alert, 'color', `--trade-${color}`);
    await expectThemeColor(alert, 'background-color', `--trade-${color}-tint`);
    await expectThemeColor(alert, 'border-top-color', `--trade-${color}-border`);
    await expect(alert).toHaveCSS('padding', '10px 12px');
    await expect(alert).toHaveCSS('font-size', '13px');
  };
  const summaryLine = name => ticket.getByRole('term').filter({ hasText: name }).locator('+ dd');
  async function checkCreateFields() {
    const pair = ticket.getByRole('button', { name: /^Order asset pair:/ });
    const strike = ticket.getByLabel('Strike price').locator('..');
    const premiumBox = ticket.getByLabel(/^(Limit Price|Premium) \(/).locator('..');
    const amountBox = ticket.getByLabel(/^Amount/).locator('..');
    for (const control of [strike, selectDate, premiumBox, amountBox, timeInForce]) {
      await expect(control).toHaveCSS('height', await pair.evaluate(element => getComputedStyle(element).height));
      await expect(control).toHaveCSS('border-radius', '12px');
      await expect(control).toHaveCSS('border-top-width', '1px');
    }
    await expect(ticket.getByRole('heading', { name: 'Contract', exact: true })).toHaveCount(0);
    await expect(timeInForce).toHaveText('Good Till Cancelled (GTC)');
    await timeInForce.click();
    const policies = page.getByRole('listbox', { name: 'Time in Force' });
    await expect(policies.getByRole('option', { name: /Fill or Kill/ })).toHaveAttribute('aria-disabled', 'true');
    await expect(policies.getByRole('option', { name: /Immediate or Cancel/ })).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await expect(policies).toBeVisible();
    await policies.getByRole('option', { name: /Good Till Cancelled/, selected: true }).click();
    await expect(policies).toBeHidden();
    await expect(summaryLine('Time in force')).toHaveText('Good Till Cancelled (GTC)');
  }
  const calendar = ticket.getByRole('group', { name: 'Expiration calendar' });
  const calendarPanel = ticket.locator('.testnet-expiry-calendar');
  const days = calendar.locator('.testnet-expiry-days');
  const selectExpiry = async day => {
    await selectDate.click();
    await days.getByRole('button', { name: `${day} December 2026`, exact: true }).click();
    await expect(calendar).toHaveCount(0);
  };
  const close = async () => {
    await ticket.getByRole('button', { name: 'Close option details' }).click();
    await expect(ticket).toHaveCount(0);
  };
  const create = page.getByRole('button', { name: 'Create order', exact: true });
  await expect(create).toHaveCSS('font-size', '14px');
  await expect(create).toHaveCSS('font-weight', '500');
  await create.click();
  await checkEntry();
  await expect(ticket.locator('.theme-toggle')).toHaveCount(0);
  const headerTheme = page.locator('.trade-app-header .theme-toggle');
  await expect(headerTheme).toHaveCount(1);
  await expect(ticket.getByRole('radiogroup', { name: 'Option expiration', exact: true })).toHaveCount(0);
  await expect(ticket.getByRole('group', { name: 'Upcoming expiry days (UTC)' })).toHaveCount(0);
  await expect(selectDate).toHaveCount(1);
  await expect(selectDate.locator('.trade-skeleton')).toBeVisible();
  await selectDate.click();
  await expect(calendarPanel.locator('.testnet-expiry-day-skeletons .trade-skeleton')).toHaveCount(35);
  await expect(calendarPanel.locator('.testnet-expiry-day-skeletons .trade-skeleton').first()).toBeVisible();
  await expect(days.getByRole('button')).toHaveCount(0);
  drawerCatalog.resolve();
  await expect(pageExpiries.getByRole('radio')).toHaveText(['10 Dec', '15 Dec']);
  await expect(pageExpiries.getByRole('radio', { name: '10 Dec' })).toBeChecked();
  await expect(days.getByRole('button', { disabled: false })).toHaveText(['10', '15']);
  await expect(selectDate).toHaveText('Dec 10');
  const calendarRefresh = Promise.withResolvers();
  catalogReadGate = calendarRefresh.promise;
  const calendarRefreshRead = page.waitForRequest('**/api/options/testnet');
  await refocus();
  await calendarRefreshRead;
  await expect(selectDate).toHaveText('Dec 10');
  await expect(selectDate).toHaveAttribute('aria-expanded', 'true');
  await expect(days.getByRole('button', { pressed: true })).toHaveText('10');
  calendarRefresh.resolve();
  for (const theme of ['dark', 'light']) {
    await headerTheme.press('Enter');
    await expect.poll(() => page.evaluate(() => window.themeTransitions.at(-1))).toEqual([theme, '0.15s']);
    await expectThemeColor(page.locator('body'), 'background-color', '--trade-bg-canvas');
    await expectThemeColor(page.locator('.options-chain-panel'), 'background-color', '--trade-bg-surface');
    await expectThemeColor(ticket, 'background-color', '--trade-bg-overlay');
    await expectThemeColor(calendarPanel, 'background-color', '--trade-bg-overlay');
    const selectedDay = days.getByRole('button', { pressed: true });
    await expect(selectedDay).toHaveText('10');
    await expectThemeColor(selectedDay, 'border-color', '--trade-accent');
    for (const header of ['Calls', 'Puts']) {
      const heading = desktopBook.getByRole('columnheader', { name: header, exact: true });
      if (theme === 'dark') await expect(heading).toHaveCSS('color', 'rgb(255, 255, 255)');
      else await expectThemeColor(heading, 'color', '--trade-text-primary');
    }
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await headerTheme.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(days.getByRole('button', { pressed: true })).toHaveText('10');
  expect(await page.evaluate(() => window.themeTransitions)).toEqual([['dark', '0.15s'], ['light', '0.15s']]);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await selectDate.click();
  await expect(calendarPanel).toBeHidden();
  await selectDate.blur();
  await expectThemeColor(selectDate, 'border-top-color', '--trade-border-default');
  const formGeometry = () => ticket.getByLabel('Limit Price (USDC / XLM)').evaluate(input => [input.offsetTop, input.offsetHeight]);
  const closedGeometry = await formGeometry();
  await calendarPanel.evaluate(panel => {
    window.expiryTransitions = [];
    panel.addEventListener('transitionrun', event => {
      if (event.target === panel && event.propertyName === 'opacity') window.expiryTransitions.push(panel.dataset.open);
    });
  });
  await selectDate.press('Enter');
  await expect(days.getByRole('button', { disabled: false })).toHaveText(['10', '15']);
  await days.getByRole('button', { name: '10 December 2026', exact: true }).focus();
  await expectThemeColor(selectDate, 'border-top-color', '--trade-accent');
  await expect(selectDate).toHaveCSS('border-top-width', '1px');
  await expect(days.getByRole('button', { pressed: true })).toHaveText('10');
  await expect.poll(() => page.evaluate(() => window.expiryTransitions)).toEqual(['true']);
  await expect(calendarPanel).toHaveCSS('opacity', '1');
  expect(await formGeometry()).toEqual(closedGeometry);
  await days.getByRole('button', { name: '10 December 2026', exact: true }).press('Escape');
  await expect(calendar).toHaveCount(0);
  await expect(selectDate).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.expiryTransitions)).toEqual(['true', 'false']);
  await expect(calendarPanel).toBeHidden();
  await selectExpiry(15);
  await expect(selectDate).toHaveText('Dec 15');
  await checkCreateFields();
  await expect(pageExpiries.getByRole('radio', { name: '15 Dec' })).toBeChecked();
  await expect(page.locator('.options-desktop-chain caption')).toContainText('2026-12-15 00:00:00 UTC');
  await selectDate.click();
  await expect(days.getByRole('button', { pressed: true })).toHaveText('15');
  await selectDate.click();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await selectDate.click();
  await expect(calendarPanel).toHaveCSS('transition-duration', '0.001s');
  await ticket.getByLabel('Strike price').click();
  await expect(calendarPanel).toBeHidden();
  await ticket.getByLabel('Strike price').blur();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const place = ticket.getByRole('button', { name: 'Place buy order', exact: true });
  await expect(place).toBeEnabled();
  await expect(ticket.locator('time')).toHaveAttribute('datetime', new Date(expiry * 1000).toISOString());
  await expect(ticket.locator('#option-strike-help')).toHaveCount(0);
  await expect(ticket.locator('.option-drawer-action').locator(':scope > *')).toHaveCount(1);
  await expect(ticket.getByRole('heading', { name: 'Option Size' })).toHaveCount(0);
  await expect(ticket.getByText('You Pay', { exact: true })).toHaveCount(0);
  await expect(summaryLine('Network fee')).toHaveText('— XLM');
  await expect(summaryLine('Total premium')).toHaveText('— USDC');
  const profitTab = ticket.getByRole('tab', { name: 'Profit Simulation', exact: true });
  const summaryTab = ticket.getByRole('tab', { name: 'Order Summary', exact: true });
  const metric = name => ticket.getByRole('term').filter({ hasText: name }).locator('+ dd');
  const payoffChart = ticket.locator('.option-payoff-chart');
  await profitTab.click();
  await expect(metric('Break-even price')).toHaveText('—');
  await expect(payoffChart).toHaveText('—');
  await summaryTab.click();
  const amountInput = ticket.getByLabel('Amount (XLM)', { exact: true });
  const premium = ticket.getByLabel('Limit Price (USDC / XLM)', { exact: true });
  for (const input of [ticket.getByLabel('Strike price'), premium, amountInput]) {
    const wrapper = input.locator('xpath=..');
    await expectThemeColor(wrapper, 'border-top-color', '--trade-border-default');
    await input.focus();
    await expectThemeColor(wrapper, 'border-top-color', '--trade-accent');
    await expect(wrapper).toHaveCSS('border-top-width', '1px');
    await input.blur();
  }
  await expect(amountInput).toHaveValue('');
  await expect(amountInput).toHaveAttribute('placeholder', '0.00');
  await expect(premium).toHaveValue('1.00');
  await expect(premium).toBeEditable();
  await expect(drawerFeedback).toHaveCount(0);
  await place.click();
  await expect(drawerFeedback.getByRole('paragraph')).toHaveText('Enter an amount in XLM.');
  await checkFeedback(drawerFeedback, 'error', 'negative', 'Amount required');
  expect(simulations).toHaveLength(0);
  await expect(ticket).toBeVisible();
  await expect(ticket.getByRole('heading', { name: 'Buy premium' })).toHaveCount(0);
  await premium.fill('0.0036');
  await amountInput.fill('1000.000');
  await expect(amountInput).toHaveValue('1000.000');
  await amountInput.blur();
  await expect(amountInput).toHaveValue('1,000');
  await expect(summaryLine('Total premium')).toHaveText('3.60 USDC');
  await expect(summaryLine('Escrow at submission')).toHaveText('3.60 USDC');
  await premium.fill('1');
  await ticket.getByLabel('Strike price').fill('0.1500');
  await amountInput.fill('2.0000001');
  await expect(summaryLine('Total premium')).toHaveText('2.0000001 USDC');
  await premium.fill('1.275');
  await expect(summaryLine('Total premium')).toHaveText('2.5500001 USDC');
  await amountInput.clear();
  await expect(summaryLine('Total premium')).toHaveText('— USDC');
  await amountInput.fill('3.0000001');
  await expect(premium).toHaveValue('1.275');
  await expect(summaryLine('Size')).toHaveText('3.0000001 XLM');
  await expect(summaryLine('Total premium')).toHaveText('3.8250001 USDC');
  await expect(summaryLine('Escrow at submission')).toHaveText('3.8250001 USDC');
  await profitTab.click();
  await expect(metric('Break-even price')).toHaveText('1.4250 USDC');
  await expect(metric('Maximum loss or obligation')).toHaveText('3.8250001 USDC');
  await ticket.getByRole('button', { name: 'Put', exact: true }).click();
  await expect(metric('Break-even price')).toHaveText('—');
  await expect(ticket.getByRole('img', { name: /Bought put payoff/ })).toBeVisible();
  await ticket.getByRole('button', { name: 'Call', exact: true }).click();
  await summaryTab.click();
  expectedAmount = 30_000_001n;
  expectedPremium = 38_250_001n;
  expectedStrike = 15_000_000_000_000n;
  await place.click();
  await expect(ticket.getByRole('button', { name: 'Submitting…' })).toBeDisabled();
  await page.getByRole('button', { name: 'Reject test wallet request', exact: true }).click();
  await expect(drawerFeedback).toHaveAttribute('data-tone', 'error');
  expect(simulations).toHaveLength(1);
  await expect(place).toBeEnabled();
  expectedAmount = 20_000_001n;
  expectedPremium = 1_000_001n;
  expectedStrike = 15_000_000_000_001n;
  await selectExpiry(10);
  enabledExpiries = [expiry];
  await close();
  await refocus();
  await expect(pageExpiries.getByRole('radio', { name: '10 Dec' })).toHaveCount(0);
  await expect(pageExpiries.getByRole('radio', { name: '15 Dec' })).toBeChecked();
  await create.click();
  await checkEntry();
  await selectDate.click();
  await expect(days.getByRole('button', { disabled: false })).toHaveText(['15']);
  await expect(days.getByRole('button', { pressed: true })).toHaveText('15');
  await expect(amountInput).toHaveValue('');
  await expect(premium).toHaveValue('1.00');
  await expect(place).toBeEnabled();
  await close();
  nextOrder = 2;
  orders.set(1, { ...series, id: u32(1), trader: addr(writer), side: tag('Sell'), status: tag('Open'), escrowed: series.amount });
  const seedStrike = 15_200_000_000_009n;
  orders.set(2, { ...series, id: u32(2), strike: amount(seedStrike), trader: addr(writer),
    side: tag('Buy'), status: tag('Open'), escrowed: series.premium });
  await refocus();
  await expect(pageExpiries.getByRole('radio', { name: '15 Dec' })).toBeChecked();
  const buyQuote = page.getByRole('button', { name: /Buy Call at 0\.15000000000001 strike for 0\.05000005 USDC per XLM, 2\.0000001 XLM/ }).filter({ visible: true });
  const secondStrikeQuote = page.getByRole('button', { name: /^Sell Call at 0\.15200000000009 strike for / }).filter({ visible: true });
  const draftCases = [['Buy', 'Call'], ['Sell', 'Put'], ['Buy', 'Put'], ['Sell', 'Call']];
  await page.setViewportSize({ width: 1920, height: 900 });
  for (const [index, [side, kind]] of draftCases.entries()) {
    const touch = index === 3;
    const exactStrike = touch ? '0.15200000000009' : '0.15000000000001';
    const cell = page.getByRole('button', { name: `Create order: ${side} ${kind} at ${exactStrike} strike`, exact: true }).filter({ visible: true });
    await expect(cell).toBeEnabled();
    await cell.hover({ position: { x: 2, y: 3 } });
    await expect(cell.locator('.option-quote-create-label')).toHaveCSS('opacity', '1');
    await page.mouse.move(1, 1);
    if (touch) {
      await page.setViewportSize({ width: 390, height: 844 });
      await cell.tap();
    } else {
      const createLabel = cell.locator('.option-quote-create-label');
      await expect(createLabel).toHaveCSS('opacity', '0');
      const size = element => element.evaluate(el => [el.offsetWidth, el.offsetHeight]);
      expect(await size(cell)).toEqual(await size(buyQuote));
      if (index === 0) {
        const row = cell.locator('xpath=ancestor::tr');
        const idleRowColor = await row.evaluate(element => getComputedStyle(element).backgroundColor);
        await expect(row).toHaveCSS('transition-property', 'background-color');
        await cell.hover();
        await expect(createLabel).toHaveCSS('opacity', '1');
        await expectThemeColor(cell.locator('.option-quote-surface'), 'background-color', '--trade-hover-wash-strong');
        await expectThemeColor(row, 'background-color', '--trade-row-hover');
        expect(await size(cell)).toEqual(await size(buyQuote));
        await buyQuote.hover();
        await expect(createLabel).toHaveCSS('opacity', '0');
        await expectThemeColor(buyQuote.locator('.option-quote-surface'), 'background-color', '--trade-negative-tint');
        await expect(buyQuote.locator('.option-quote-surface')).toHaveCSS('transition-property', 'background-color, border-color');
        await secondStrikeQuote.hover();
        await expectThemeColor(secondStrikeQuote.locator('.option-quote-surface'), 'background-color', '--trade-positive-tint');
        await expect(row).toHaveCSS('background-color', idleRowColor);
        await secondStrikeQuote.evaluate(button => {
          button.dataset.beforeQuoteRefresh = 'true';
          button.addEventListener('transitionrun', () => { button.dataset.replayedOnRefresh = 'true'; });
        });
        const refreshedPremium = amount(2_000_001n);
        orders.set(2, { ...orders.get(2), premium: refreshedPremium, escrowed: refreshedPremium });
        await refocus();
        await expect(secondStrikeQuote).toHaveText('0.10000004');
        await expect(secondStrikeQuote).toHaveAttribute('data-before-quote-refresh', 'true');
        await expect(secondStrikeQuote).not.toHaveAttribute('data-replayed-on-refresh', 'true');
        await cell.click();
      } else {
        await cell.focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        await expect(cell).toBeFocused();
        await expect(createLabel).toHaveCSS('opacity', '1');
        await expectThemeColor(cell.locator('.option-quote-surface'), 'background-color', '--trade-hover-wash-strong');
        await cell.press('Enter');
      }
    }
    await checkEntry();
    await expect(ticket.getByRole('group', { name: 'Order side', exact: true })
      .getByRole('button', { name: side, exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(ticket.getByRole('group', { name: 'Option type', exact: true })
      .getByRole('button', { name: kind, exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(ticket.getByLabel('Strike price')).toHaveValue(touch ? '0.15200000000009' : '0.15000000000001');
    await expect(ticket.getByRole('button', { name: 'Order asset pair: XLM / USDC' })).toBeVisible();
    await expect(ticket.locator('time')).toHaveAttribute('datetime', new Date(expiry * 1000).toISOString());
    if (touch) {
      await selectDate.tap();
      const selectedDay = days.getByRole('button', { pressed: true });
      await expect(selectedDay).toBeInViewport();
      await selectedDay.tap();
      await expect(calendarPanel).toBeHidden();
      expectedStrike = seedStrike;
      expectedPremium = 1_000_000n;
      expectedSide = 'Sell';
      await amountInput.fill('2.0000001');
      await premium.fill('0.05');
      await ticket.getByRole('button', { name: 'Place sell order' }).click();
      await page.getByRole('button', { name: 'Reject test wallet request', exact: true }).click();
      await expect(drawerFeedback).toHaveAttribute('data-tone', 'error');
      expect(simulations).toHaveLength(2);
      expectedSide = 'Buy';
      expectedStrike = 15_000_000_000_001n;
      expectedPremium = 1_000_001n;
    }
    await close();
  }
  await page.setViewportSize({ width: 1920, height: 900 });
  nextOrder = 5;
  orders.set(3, { ...orders.get(1), id: u32(3), kind: tag('Put') });
  orders.set(4, { ...orders.get(2), id: u32(4), kind: tag('Put') });
  orders.set(5, { ...orders.get(2), id: u32(5), kind: tag('Put'), strike: series.strike,
    premium: amount(500_000n), escrowed: amount(500_000n), trader: addr(address) });
  await refocus();
  for (const [side, kind, strike] of [
    ['Buy', 'Call', '0.15000000000001'], ['Sell', 'Call', '0.15200000000009'],
    ['Buy', 'Put', '0.15000000000001'], ['Sell', 'Put', '0.15200000000009'],
  ]) {
    const price = resultRows.getByRole('button', { name: new RegExp(`^${side} ${kind} at ${strike} strike for`) });
    await expect(price).toHaveCSS('cursor', 'pointer');
    await price.click({ position: { x: 2, y: 3 } });
    await checkEntry();
    await expect(ticket.getByRole('heading', { name: 'XLM / USDC · ' + strike })).toBeVisible();
    await expect(ticket.locator('.option-selected-quote')).toContainText('Selected ' + side);
    await expect(ticket.locator('.option-drawer-contract-line')).toContainText(kind);
    await expect(ticket.getByLabel(`${side} premium (USDC)`, { exact: true })).not.toBeEditable();
    await expect(ticket.locator('time')).toHaveAttribute('datetime', new Date(expiry * 1000).toISOString());
    await close();
  }
  await resultRows.getByRole('button', { name: /Sell Put at 0\.15000000000001.*Your order/ }).click();
  await checkEntry();
  await expect(ticket.getByRole('button', { name: 'Your order' })).toBeDisabled();
  await expect(drawerFeedback).toContainText('Manage it in Positions & Orders.');
  await close();
  for (const id of [3, 4, 5]) orders.delete(id);
  await page.setViewportSize({ width: 1280, height: 800 });
  // The best ask spans orders older than the first history page. The wallet's
  // own order contributes to the displayed size and can be inspected.
  nextOrder = 33;
  orders.set(31, { ...orders.get(1), id: u32(31), side: tag('Buy'), premium: amount(600_000n) });
  orders.set(32, { ...orders.get(1), id: u32(32), amount: amount(40_000_002n), premium: amount(2_000_002n) });
  orders.set(33, { ...orders.get(1), id: u32(33), trader: addr(address) });
  await refocus();
  const aggregate = resultRows.getByRole('button', { name: /Buy Call at 0\.15000000000001.*8\.0000004 XLM.*3 whole orders/ });
  const aggregateRow = aggregate.locator('xpath=ancestor::tr');
  await expect(aggregateRow.locator('.option-level-size').nth(1)).toHaveText('8.0000004');
  await expect(aggregateRow.locator('.options-strike-cell')).toHaveText('0.15000000000001');
  await aggregate.click();
  await checkEntry();
  await expect(ticket.getByRole('heading', { name: 'XLM / USDC · 0.15000000000001', exact: true })).toBeVisible();
  const wholeOrders = ticket.getByRole('combobox', { name: 'Whole order at this price' });
  await expect(wholeOrders).toHaveValue('1');
  await wholeOrders.selectOption('33');
  await expect(ticket.getByRole('button', { name: 'Your order' })).toBeDisabled();
  await wholeOrders.selectOption('32');
  await expect(summaryLine('Total premium')).toHaveText('0.2000002 USDC');
  await expect(summaryLine('Size')).toHaveText('4.0000002 XLM');
  await expect(summaryLine('Time in force')).toHaveText('Good Till Cancelled (GTC)');
  expectedAmount = 40_000_002n;
  expectedPremium = 2_000_002n;
  await ticket.getByRole('button', { name: 'Buy 1 option', exact: true }).click();
  await page.getByRole('button', { name: 'Reject test wallet request', exact: true }).click();
  await expect(drawerFeedback).toHaveAttribute('data-tone', 'error');
  expect(simulations).toHaveLength(3);
  expectedAmount = 20_000_001n;
  expectedPremium = 1_000_001n;
  await close();
  orders.delete(31);
  orders.delete(32);
  orders.delete(33);
  orders.delete(2);
  nextOrder = 1;
  await refocus();
  const buyFill = ticket.getByRole('button', { name: 'Buy 1 option', exact: true });
  const matchOrders = ticket.getByRole('button', { name: 'Match orders', exact: true });
  await buyQuote.click();
  await checkEntry();
  await expect(ticket.locator('time')).toHaveAttribute('datetime', new Date(expiry * 1000).toISOString());
  await expect(ticket.locator('.option-selected-quote--buy')).toContainText('Selected Buy');
  const fixedBuyPremium = ticket.getByLabel('Buy premium (USDC)', { exact: true });
  await expect(fixedBuyPremium).toHaveValue('0.1000001');
  await expect(fixedBuyPremium).not.toBeEditable();
  await expect(ticket.locator('.option-premium-adjustment-stepper')).toHaveCount(0);
  await expect(ticket.locator('.theme-toggle')).toHaveCount(0);
  await expect(ticket.getByRole('heading', { name: 'Option Size' })).toBeVisible();
  await expect(ticket.getByLabel('You Pay')).toHaveValue('0.1000001');
  await expect(ticket.getByRole('button', { name: 'Increase option size' })).toBeDisabled();
  const testnetBuyDesign = await drawerDesign();
  await expect(summaryLine('Total premium')).toHaveText('0.1000001 USDC');
  await profitTab.click();
  await expect(metric('Break-even price')).toHaveText('0.2000 USDC');
  await expect(metric('Maximum loss or obligation')).toHaveText('0.1000001 USDC');
  for (const theme of ['dark', 'light', 'dark']) {
    if (await page.locator('html').getAttribute('data-theme') !== theme) await headerTheme.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    for (const [marker, token] of [['current', '--trade-warning'], ['strike', '--trade-text-primary'], ['break-even', '--trade-accent-text']]) {
      const line = `.option-chart-marker--${marker}`;
      await expectThemeColor(payoffChart.locator(line), 'stroke', token);
      await expectThemeColor(ticket.locator('.option-chart-legend').locator(line), 'stroke', token);
    }
    await expectThemeColor(payoffChart.locator('.option-chart-line--profit'), 'stroke', '--trade-positive');
    await expectThemeColor(payoffChart.locator('.option-chart-line--loss'), 'stroke', '--trade-negative');
  }
  await summaryTab.click();
  const warning = drawerFeedback.getByText('Switch your wallet to Stellar Testnet.', { exact: true });
  await page.evaluate(() => {
    window.__spotTestWallet.network = 'Public Global Stellar Network ; September 2015';
    window.dispatchEvent(new Event('focus'));
  });
  await expect(warning).toHaveCount(0);
  await buyFill.click();
  await expect(warning).toBeVisible();
  await checkFeedback(drawerFeedback, 'warning', 'warning', 'Wallet network mismatch');
  expect(simulations).toHaveLength(3);
  await page.evaluate(() => {
    window.__spotTestWallet.network = 'Test SDF Network ; September 2015';
    window.__spotTestWallet.networkResponse = { network: 'TESTNET', networkPassphrase: '' };
    window.dispatchEvent(new Event('focus'));
  });
  await expect(buyFill).toBeEnabled();
  await buyFill.click();
  await page.getByRole('button', { name: 'Reject test wallet request', exact: true }).click();
  await expect(drawerFeedback).toHaveAttribute('data-tone', 'error');
  await expect(buyFill).toBeEnabled();
  expect(await drawerFeedback.evaluate(element => {
    const panel = element.closest('.option-trade-panel');
    const summary = panel.querySelector('.option-order-summary');
    return Boolean(summary.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING);
  })).toBe(true);
  expect(submissions).toHaveLength(0);
  await buyFill.click();
  await approve();
  await expect.poll(() => firstOrderHash).toMatch(/^[a-f0-9]{64}$/);
  const waiting = drawerFeedback.getByText(/Waiting for a keeper/);
  await expect(waiting).toHaveCount(0);
  releaseConfirmation();
  await expect(waiting).toBeVisible();
  await expect(drawerFeedback).toHaveAttribute('data-tone', 'warning');
  await expect(drawerFeedback.getByRole('link', { name: 'View transaction' }))
    .toHaveAttribute('href', 'https://stellar.expert/explorer/testnet/tx/' + firstOrderHash);
  await expect(page.locator('.options-notification')).toHaveCount(0);
  await close();
  await page.getByRole('tab', { name: 'Unfilled' }).click();
  await expect(page.getByText('Cancel an open order to reclaim its escrow, including after expiry.')).toHaveCount(0);
  const openOrder = page.getByRole('row').filter({ has: page.getByRole('button', { name: 'Cancel #2', exact: true }) });
  const columnCenters = () => page.locator('.position-table thead th').evaluateAll(headers =>
    headers.map(header => header.offsetLeft + header.offsetWidth / 2));
  await expect(openOrder.locator('[data-label="Order Price"]')).toHaveText('0.05000005 USDC');
  const centers = await columnCenters();
  expect(centers).toHaveLength(8);
  await expect(openOrder.getByRole('cell', { name: '0.1000001 USDC', exact: true })).toBeVisible();
  await expect(openOrder.getByRole('cell', { name: '2.0000001 XLM', exact: true })).toBeVisible();
  await expect(openOrder.getByRole('cell', { name: 'Waiting for match', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel #2', exact: true }).click(); await approve();
  await expect(pageFeedback.getByText('Cancellation confirmed on Testnet', { exact: true })).toBeVisible();
  await checkFeedback(pageFeedback, 'success', 'positive', 'Cancellation confirmed on Testnet');
  await expect(pageFeedback.getByRole('link', { name: 'View transaction' }))
    .toHaveAttribute('href', /^https:\/\/stellar\.expert\/explorer\/testnet\/tx\/[a-f0-9]{64}$/);
  await expect(page.getByRole('button', { name: 'Cancel #2', exact: true })).toHaveCount(0);
  await buyQuote.click();
  await buyFill.click(); await approve();
  await expect(waiting).toBeVisible();
  await matchOrders.click(); await approve();
  await expect(drawerFeedback.locator('strong')).toHaveText('Fill confirmed on Testnet');
  await expect(drawerFeedback.locator('p')).toHaveText('Position #1 opened.');
  await expect(ticket.getByRole('button', { name: 'Order filled', exact: true })).toBeDisabled();
  await close();
  await page.getByRole('tab', { name: 'Positions', exact: true }).click();
  const long = page.locator('.position-row').filter({ hasText: 'Long' });
  await expect(long).toContainText('−0.1000001 USDC');
  expect(await columnCenters()).toEqual(centers);
  await long.click();
  const panel = page.locator('.position-panel');
  await expect(panel).toContainText('Position ID#1');
  await expect(panel).toContainText('Locked collateral2.0000001 XLM');
  await expect(panel).toContainText('OTM');
  await expect(panel.getByRole('link')).toHaveAttribute('href', 'https://stellar.expert/explorer/testnet/tx/' + 'a'.repeat(64));
  await panel.locator('.option-payoff-chart svg').hover();
  await expect(panel.locator('.option-chart-tooltip')).toBeVisible();
  await long.getByRole('button').press('Enter');
  await expect(panel).toBeHidden();
  await expect(buyQuote).toHaveCount(0);

  nextOrder = 4;
  orders.set(4, { ...series, id: u32(4), trader: addr(writer), side: tag('Buy'), status: tag('Open'), escrowed: series.premium });
  expectedSide = 'Sell';
  await refocus();
  const sellQuote = page.getByRole('button', { name: /Sell Call at 0\.15000000000001 strike for 0\.05000005 USDC/ }).filter({ visible: true });
  await sellQuote.click();
  await expect(ticket.locator('.option-selected-quote--sell')).toContainText('Selected Sell');
  const fixedSellPremium = ticket.getByLabel('Sell premium (USDC)', { exact: true });
  await expect(fixedSellPremium).toHaveValue('0.1000001');
  await expect(fixedSellPremium).not.toBeEditable();
  await expect(ticket.locator('.option-premium-adjustment-stepper')).toHaveCount(0);
  await expect(ticket.getByLabel('Required Collateral')).toHaveValue('2.0000001');
  const testnetSellDesign = await drawerDesign();
  await profitTab.click();
  await expect(metric('Maximum profit')).toHaveText('0.1000001 USDC');
  await expect(metric('Maximum loss or obligation')).toHaveText('Uncapped');
  await summaryTab.click();
  await ticket.getByRole('button', { name: 'Sell 1 option', exact: true }).click(); await approve();
  await expect(waiting).toBeVisible();
  await matchOrders.click(); await approve();
  await expect(drawerFeedback.locator('strong')).toHaveText('Fill confirmed on Testnet');
  await expect(drawerFeedback.locator('p')).toHaveText('Position #2 opened.');
  await close();
  const short = page.locator('.position-row').filter({ hasText: 'Short' });
  await expect(short).toContainText('+0.1000001 USDC');
  await expect(sellQuote).toHaveCount(0);

  // Replay position #1 from Testnet ledger 6246625 with the fixture wallet on each side.
  const previous = new Map(positions);
  const positionOne = { ...positions.get(1), strike: amount(12170000000000n), amount: amount(1000000000n),
    collateral: amount(1000000000n), premium: amount(10000000n), expiry: u64(1797379200) };
  positions.set(1, positionOne);
  positions.delete(2);
  indexValue = 12170000000000n;
  await refocus();
  await expect(long).toContainText('XLM 0.1217 Call');
  await expect(long).toContainText('−1.00 USDC');
  await long.click();
  await expect(panel).toContainText('ATM');
  await expect(panel).toContainText('2026-12-16 00:00:00 UTC');
  await expect(long.locator('[data-label="Entry Price"]')).toHaveText('0.01 USDC');
  await expect(panel).toContainText('Total premium1.00 USDC');
  positions.set(1, { ...positionOne, buyer: addr(writer), seller: addr(address) });
  await refocus();
  await expect(short).toContainText('+1.00 USDC');
  await expect(short).toContainText('0.1317 USDC');
  indexValue = 14000000000000n;
  await refocus();
  await expect(short).toContainText('−0.83 USDC');
  await expect(panel).toContainText('ITM');
  observationAge = 601;
  indexValue = 11860000000000n;
  await refocus();
  await expect(short).toContainText('+1.00 USDC');
  await expect(short.locator('.position-indicative')).toHaveAttribute('aria-label', /0.1186 USDC.*UTC/);
  await expect(panel.locator('.option-chart-legend')).toContainText('0.1186');
  await expect(panel).toContainText('OTM');
  await expect(panel.locator('.option-chart-current')).toBeVisible();
  const chart = panel.locator('.option-payoff-chart');
  const currentPoint = chart.locator('.option-chart-current');
  const cursorPoint = chart.locator('.option-chart-point');
  await panel.getByRole('heading', { name: 'Position details' }).hover();
  await cursorPoint.hover();
  await expect(chart.getByRole('status')).toContainText('+1.00 USDC');
  await chart.locator('svg').press('ArrowRight');
  await expect(cursorPoint).toHaveAttribute('data-active', 'true');
  await chart.locator('svg').press('Escape');
  await expect(cursorPoint).toHaveAttribute('data-active', 'false');
  await expect.poll(() => cursorPoint.getAttribute('cx')).toBe(await currentPoint.getAttribute('cx'));
  indexValue = 0n;
  await refocus();
  await expect(short.locator('[data-label="Est. P&L at Expiry"]')).toHaveText('—');
  await expect(panel.locator('.option-chart-marker--current')).toHaveCount(0);
  await expect(panel).not.toContainText('ITM');
  observationAge = 0;
  indexValue = 12500000000000n;
  await refocus();
  await expect(short).toContainText('+0.67 USDC');
  await expect(panel).toContainText('ITM');
  await short.click();
  await expect(panel).toBeHidden();
  for (const [id, record] of previous) positions.set(id, record);
  indexValue = 12000000000000n;
  await refocus();
  await expect(short).toContainText('+0.1000001 USDC');
  nextOrder = 6;
  orders.set(6, { ...series, id: u32(6), trader: addr(writer), side: tag('Buy'), status: tag('Open'), escrowed: series.premium });
  await refocus();
  await sellQuote.click();
  await expect(drawerFeedback).toHaveCount(0);
  chainTime = expiry + 10;
  await refocus();
  await expect(pageExpiries.getByRole('radio')).toHaveCount(0);
  await expect(drawerFeedback).toHaveCount(0);
  await ticket.getByRole('button', { name: 'Sell 1 option', exact: true }).click();
  await expect(drawerFeedback).toContainText('Order expired');
  await close();
  await page.getByRole('tab', { name: 'Positions', exact: true }).click();
  await expect(long).toContainText('Awaiting settlement');
  await expect(long.locator('[data-label="Est. P&L at Expiry"]')).toHaveText('—');
  await long.click();
  await expect(panel).toContainText('Waiting for the expiry observation.');
  await expect(panel.getByRole('button', { name: 'Settle #1' })).toHaveCount(0);
  roundAvailable = true;
  await refocus();
  await page.getByRole('button', { name: 'Settle #1', exact: true }).click();
  await approve(); await approve(); await approve();
  await expect(pageFeedback.getByText('Settlement confirmed on Testnet', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'History' }).click();
  await page.getByRole('button', { name: /position #1$/i }).click();
  expect(await columnCenters()).toEqual(centers);
  await expect(page.getByText('Settlement payout 0.12 XLM')).toBeVisible();
  await page.getByRole('button', { name: 'Create order', exact: true }).click();
  await expect(selectDate).toBeDisabled();
  await expect(page.getByText(/No upcoming expiry is enabled|No upcoming tradable expiries|Reading the Options contract|Loading expiries/)).toHaveCount(0);
  await expect(place).toBeEnabled();
  await close();
  expiryReadError = true;
  await refocus();
  // An unrelated read error should still be visible after a successful action.
  await expect(pageFeedback).toContainText('Testnet event index unavailable.');
  await expect(page.getByText('Contract read failed', { exact: true })).toBeVisible();
  await expect(resultRows).toContainText('Order book unavailable.');
  await expect(placeholders).toBeHidden();
  await expect(page.getByText('No upcoming expiry is enabled on the Testnet contract.', { exact: true })).toHaveCount(0);
  expect(submissions).toEqual(['create_order','cancel_order','create_order','match_orders','create_order','match_orders',
    'capture_chainlink_at','capture_chainlink_at','settle']);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  // The Mainnet preview needs a clock before its October fixture orders expire.
  await page.clock.setFixedTime(new Date(Date.UTC(2026, 8, 12, 12)));
  await page.getByRole('button', { name: 'Testnet. Switch to Mainnet' }).click();
  await expect(page.getByRole('heading', { name: mainnetHeading, exact: true })).toBeVisible();
  if (mainnetHeading === 'Options') {
    for (const [action, design] of [['Buy', testnetBuyDesign], ['Sell', testnetSellDesign]]) {
      const quoteButton = page.getByRole('button', { name: new RegExp(`^${action} Call at .+ for `) }).filter({ visible: true }).first();
      await quoteButton.click();
      await expect(ticket.locator('.option-selected-quote')).toContainText(`Selected ${action}`);
      await expect(ticket.locator('.theme-toggle')).toHaveCount(0);
      await expect(ticket.getByLabel(`${action} premium (USDC)`, { exact: true })).not.toBeEditable();
      expect(await drawerDesign()).toEqual(design);
      await close();
    }
    await page.evaluate(() => { window.drawerTransitions = []; });
    await expect(create).toHaveCSS('font-size', '14px');
    await expect(create).toHaveCSS('font-weight', '500');
    await create.click();
    await checkEntry();
    await expect(ticket.locator('.theme-toggle')).toHaveCount(0);
    await expect(ticket.getByLabel('Premium (USDC)', { exact: true })).toBeEditable();
    await expect(selectDate).toHaveText('Oct 30');
    await checkCreateFields();
    await ticket.getByRole('tab', { name: 'Greeks', exact: true }).click();
    await expect(ticket.getByRole('heading', { name: 'Position Greeks' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(ticket).toHaveCount(0);
    await page.getByRole('button', { name: 'Create order', exact: true }).click();
    await checkEntry();
    await close();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: 'Create order', exact: true }).click();
    await expect(ticket).toBeVisible();
    expect(await ticket.evaluate(drawer => getComputedStyle(drawer).transitionDuration)).toBe('0.001s');
    await close();
  }
  expect(fixtureErrors).toEqual([]);
  expect(clientErrors).toEqual([]);
});
