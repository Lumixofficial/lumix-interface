const { test, expect } = require('@playwright/test');
const {
  Address, Asset, Keypair, Networks, SorobanDataBuilder, StrKey, TransactionBuilder,
  nativeToScVal, scValToNative, xdr,
} = require('@stellar/stellar-sdk');
const { installSpotTestWallet } = require('./helpers/spot-wallet.cjs');
const { circleTestnetUsdc } = require('../components/spot-verified-assets.json');

const contract = fill => StrKey.encodeContract(new Uint8Array(32).fill(fill));
const options = contract(7);
const oracle = contract(8);
const proxy = contract(9);
const issuer = circleTestnetUsdc.issuer;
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

test('configured Testnet trades through Blux and Stellar while Mainnet stays gated', async ({ page, context }) => {
  const trader = Keypair.random();
  const address = await installSpotTestWallet(context, trader, { signingNetwork: Networks.TESTNET });
  const writer = Keypair.random().publicKey();
  const fixtureErrors = [];
  const clientErrors = [];
  page.on('pageerror', error => clientErrors.push(error.message));
  const expiry = 1_800_000_000;
  let chainTime = expiry - 300;
  let nextOrder = 1;
  let nextPosition = 0;
  let seqNum = 1000n;
  const submissions = [];
  const captured = new Set();
  const confirmed = new Set();
  const series = { amount: amount(20_000_000n), base: addr(base), quote: addr(quote), expiry: u64(expiry), kind: tag('Call'), strike: amount(15_000_000_000_000n), premium: amount(1_000_000n) };
  const orders = new Map([[1, { ...series, id: u32(1), trader: addr(writer), side: tag('Sell'), status: tag('Open'), escrowed: series.amount }]]);
  const positions = new Map();

  await page.route('https://api.blux.cc/**', route => {
    const path = new URL(route.request().url()).pathname;
    const result = path === '/auth/validate' ? { privacy_policy: '', terms: '', socials: [] }
      : path === '/auth' ? { challenge: 'lumix-options-fixture:' + address, network_passphrase: Networks.TESTNET }
      : path === '/auth/code' ? 'lumix-options-fixture-session'
      : path === '/users' ? { auth_method: 'wallet', auth_value: 'Freighter', public_key: address, wallet: address } : undefined;
    return route.fulfill({ status: result === undefined ? 404 : 200, json: { status: result === undefined ? 404 : 200, message: 'Fixture', result } });
  });
  await page.route('https://horizon-testnet.stellar.org/**', route => route.fulfill({ json: {
    account_id: address, id: address, sequence: String(seqNum), subentry_count: 1,
    balances: [
      { asset_type: 'native', balance: '1000', selling_liabilities: '0', buying_liabilities: '0' },
      { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: issuer, balance: '1000', limit: '10000', selling_liabilities: '0', buying_liabilities: '0', is_authorized: true },
    ],
  } }));
  const sorobanData = new SorobanDataBuilder().build().toXDR('base64');

  function stored(contractId, key) {
    if (key.type === 'scvLedgerKeyContractInstance') {
      if (contractId === oracle) return instance([[tag('ChainlinkProxy'), addr(proxy)]]);
      expect(contractId).toBe(options);
      return instance([
        [tag('Config'), map({ admin: addr(address), oracle: addr(oracle), paused: bool(false) })],
        [tag('ChainlinkEnabled'), bool(true)], [tag('NextOrder'), u32(nextOrder)], [tag('NextPosition'), u32(nextPosition)],
      ]);
    }
    const [variant, arg] = scValToNative(key);
    if (variant === 'Pair' || variant === 'Expiry') return bool(true);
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
          result = { status: 'healthy', latestLedger: 100, oldestLedger: 1, ledgerRetentionWindow: 100 }; break;
        case 'getEvents':
          result = { events: [{
            id: '001', type: 'contract', contractId: options, ledger: 90, ledgerClosedAt: new Date().toISOString(),
            pagingToken: '001', inSuccessfulContractCall: true, txHash: 'a'.repeat(64),
            topic: [symbol('expiry_updated').toXDR('base64')],
            value: map({ base: addr(base), enabled: bool(true), expiry: u64(expiry), quote: addr(quote) }).toXDR('base64'),
          }], latestLedger: 100, oldestLedger: 1, cursor: '001' }; break;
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
        case 'simulateTransaction': {
          const tx = TransactionBuilder.fromXDR(request.params.transaction, Networks.TESTNET);
          const call = tx.operations[0].func.invokeContract;
          const method = call.functionName.toString();
          let value = xdr.ScVal.scvVoid();
          if (method === 'chainlink_latest') value = map({
            price: amount(scValToNative(call.args[0]) === base ? 12_000_000_000_000n : 100_000_000_000_000n),
            round_id: u64(1), timestamp: u64(chainTime),
          });
          if (method === 'latest_round') value = map({ round_id: u64(2), timestamp: u64(expiry + 1) });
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
          if (method === 'create_order') {
            expect(args[0]).toBe(address);
            expect(args[1]).toEqual({ amount: 20_000_000n, base, expiry: BigInt(expiry), kind: ['Call'],
              premium: 1_000_000n, quote, side: ['Buy'], strike: 15_000_000_000_000n });
            const id = ++nextOrder;
            orders.set(id, { ...series, id: u32(id), trader: addr(address), side: tag('Buy'), status: tag('Open'), escrowed: series.premium });
          } else if (method === 'cancel_order') {
            expect(args).toEqual([address, 2]); orders.get(2).status = tag('Cancelled');
          } else if (method === 'match_orders') {
            expect(args).toEqual([address, 3, 1]); orders.get(3).status = orders.get(1).status = tag('Matched');
            positions.set(++nextPosition, { ...series, id: u32(nextPosition), buyer: addr(address), seller: addr(writer), status: tag('Open'),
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
          confirmed.add(hash);
          result = { hash, status: 'PENDING', latestLedger: 100, latestLedgerCloseTime: String(chainTime) };
          break;
        }
        case 'getTransaction':
          expect(confirmed.has(request.params.hash)).toBe(true);
          result = { status: 'SUCCESS', txHash: request.params.hash, ledger: 100 }; break;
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

  await page.goto('/options');
  await expect(page.getByRole('heading', { name: 'Coming soon' })).toBeVisible();
  await page.getByRole('button', { name: 'Switch to Testnet', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Open orders' })).toBeVisible();
  await expect(page.getByText('0.12 USDC', { exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Expiry', exact: true })).toHaveValue(String(expiry));
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).last().click();
  await page.getByRole('button', { name: /Freighter/ }).click();
  const approve = () => page.getByRole('button', { name: 'Approve test wallet request', exact: true }).click();
  await approve();

  const place = page.getByRole('button', { name: 'Place order', exact: true });
  await page.getByRole('button', { name: 'Use terms' }).click();
  await expect(page.getByText('Escrow at submission')).toContainText('0.1 USDC');
  await place.click();
  await expect(page.getByText(/Network fee up to/)).toBeVisible();
  await page.getByRole('button', { name: 'Reject test wallet request', exact: true }).click();
  await expect(place).toBeEnabled();
  expect(submissions).toHaveLength(0);

  await place.click();
  await approve();
  await expect(page.getByText('Order confirmed on Testnet.')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel #2', exact: true }).click(); await approve();
  await expect(page.getByText('Cancellation confirmed on Testnet.')).toBeVisible();
  await place.click(); await approve();
  await expect(page.getByText('Order confirmed on Testnet.')).toBeVisible();
  await page.getByRole('button', { name: 'Match with #1', exact: true }).click(); await approve();
  await expect(page.getByText('Match confirmed on Testnet.')).toBeVisible();

  chainTime = expiry + 10;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('button', { name: 'Settle #1', exact: true }).click();
  await approve(); await approve(); await approve();
  await expect(page.getByText('Settlement confirmed on Testnet.')).toBeVisible();
  await expect(page.getByText('Settlement payout 0.12 XLM')).toBeVisible();
  expect(submissions).toEqual(['create_order','cancel_order','create_order','match_orders','capture_chainlink_at','capture_chainlink_at','settle']);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(fixtureErrors).toEqual([]);
  expect(clientErrors).toEqual([]);
});
