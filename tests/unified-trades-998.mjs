// Read-only checks against HyperEVM and HyperCore testnet. ZRO uses its own test factory.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { Interface, getAddress, parseUnits, toBeHex } from 'ethers';
import { limitedJSON } from '../lib/limits.mjs';
import { testnetRpc } from '../scripts/v1-rpc.mjs';
import { factoryABI } from './published-unified/unified-client.mjs';
import release from '../releases/unified-998.json' with { type: 'json' };
import report from '../releases/unified-trades-998.json' with { type: 'json' };

const { owner, provider, treasury } = release;
const events = new Interface([
  'event Submitted(bytes32 indexed intent,address indexed provider,address indexed account)',
  'event CancelRequested(bytes32 indexed id,address caller,uint128 cloid)',
  'event CloseSubmitted(uint64 indexed number,uint64 sizeE8,uint64 limitE8)',
  'event ExitSubmitted(uint64 indexed revision,address indexed caller,bool takeProfit,uint64 markE8)',
  'event Settled(bytes32 indexed intent,uint64 size,uint64 usd,uint8 outcome)',
  'event RevenueSplit(bytes32 indexed intent,address indexed trigger,uint256 protocol,uint256 reward)',
  'event RoyaltyClaimed(address indexed recipient,uint256 amount)',
]);
async function rpc(method, ...args) {
  for (let i = 0; ; i++) {
    try {
      return await testnetRpc(method, args);
    } catch (err) {
      if (err.code !== 'RPC_LIMIT' || i >= 4) throw err;
      await wait(15000);
    }
  }
}
async function core(user, type, params = {}) {
  const url = type === 'userDetails'
    ? 'https://rpc.hyperliquid-testnet.xyz/explorer'
    : 'https://api.hyperliquid-testnet.xyz/info';
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type, user, ...params }), redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  assert(response.ok, type + ' HTTP ' + response.status);
  return limitedJSON(response);
}
async function receipt(hash, from, to) {
  const r = await rpc('eth_getTransactionReceipt', hash);
  assert.equal(r.transactionHash, hash);
  assert.equal(r.status, '0x1');
  assert.equal(getAddress(r.from), from);
  assert.equal(getAddress(r.to), to);
  return r;
}
function event(r, address, name) {
  const matches = r.logs.filter(l => getAddress(l.address) === address && l.topics[0] === events.getEvent(name).topicHash);
  assert.equal(matches.length, 1, name);
  return events.parseLog(matches[0]).args;
}

assert.equal(report.chainId, 998);
assert.equal(await rpc('eth_chainId'), '0x3e6');
assert.equal(report.spotFactory, release.factory);
assert.notEqual(report.zroTestFactory, release.factory);
assert.equal(report.spot.length, 12);
assert.equal(report.perps.length, 6);
const units = s => parseUnits(s, 8);
const wallets = new Set();
let protocol = 0n, reward = 0n, returned = 0n;
let canceled = 0, closed = 0, stopped = 0;
for (const row of [...report.spot, ...report.perps]) {
  const { strategy, wallet, name } = row;
  const perp = Boolean(row.orders);
  const factory = perp ? report.zroTestFactory : report.spotFactory;
  const data = factoryABI.encodeFunctionData('ownerOf', [strategy]);
  const raw = await rpc('eth_call', { to: factory, data }, 'latest');
  assert.equal(factoryABI.decodeFunctionResult('ownerOf', raw)[0], owner);
  assert(!wallets.has(wallet));
  wallets.add(wallet);
  const submitted = event(await receipt(row.submit, provider, strategy), strategy, 'Submitted');
  assert.equal(submitted.account, wallet);
  assert.equal(submitted.provider, provider);
  const cloid = toBeHex(BigInt(submitted.intent) % 2n ** 128n, 16);
  const fills = await core(wallet, 'userFills');
  assert.deepEqual(await core(wallet, 'openOrders'), []);
  const orders = row.orders ?? [row.order];
  assert.equal(fills.length, row.cancel ? 0 : orders.length);
  for (const [index, expected] of orders.entries()) {
    const { oid, hash, px, side, sz } = expected;
    const { order, status } = (await core(wallet, 'orderStatus', { oid })).order;
    assert.equal(order.coin, perp ? 'ZRO' : '@1035');
    assert.equal(order.oid, oid);
    assert.equal(order.side, side);
    assert.equal(order.reduceOnly, index > 0);
    assert.equal(units(order.origSz), units(sz));
    if (!index) assert.equal(order.cloid, cloid);
    if (row.cancel) {
      assert.equal(order.tif, 'Gtc');
      assert.equal(status, 'canceled');
      assert.equal(units(order.limitPx), units(px));
      const caller = name === 'c6a0' ? provider : owner;
      const r = await receipt(row.cancel, caller, release.spot);
      const request = event(r, release.spot, 'CancelRequested');
      assert.equal(request.caller, caller);
      assert.equal(request.cloid, BigInt(cloid));
      const block = await rpc('eth_getBlockByNumber', r.blockNumber, false);
      assert.equal(Number(block.timestamp) >= row.expiry, caller === provider);
      const { txs } = await core(wallet.toLowerCase(), 'userDetails');
      for (const [txHash, type] of [[hash, 'order'], [row.coreCancel, 'cancelByCloid']]) {
        const tx = txs.find(t => t.hash === txHash);
        assert(tx && !tx.error && getAddress(tx.user) === wallet);
        assert.equal(tx.action.type, type);
        const id = type === 'order' ? tx.action.orders[0].c : tx.action.cancels[0].cloid;
        assert.equal(id, cloid);
      }
      canceled++;
    } else {
      assert.equal(status, 'filled');
      const fill = fills.find(f => f.oid === oid);
      assert.deepEqual([fill.hash, fill.side, fill.sz, fill.px], [hash, side, sz, px]);
    }
  }
  if (!perp) continue;
  const [entry, ...exits] = orders;
  assert.equal(row.close.length, exits.length);
  assert.equal(exits.reduce((sum, o) => sum + units(o.sz), 0n), units(entry.sz));
  for (const [i, exit] of exits.entries()) {
    assert.notEqual(exit.side, entry.side);
    const r = await receipt(row.close[i], row.stop ? provider : owner, wallet);
    assert.equal(event(r, wallet, 'CloseSubmitted').sizeE8, units(exit.sz));
    if (row.stop) {
      const stop = event(r, wallet, 'ExitSubmitted');
      assert.equal(stop.caller, provider);
      assert.equal(stop.takeProfit, false);
      stopped++;
    }
    closed++;
  }
  const r = await receipt(row.settle, provider, strategy);
  const settled = event(r, report.zroMargin, 'Settled');
  const split = event(r, report.zroMargin, 'RevenueSplit');
  assert.equal(settled.intent, submitted.intent);
  assert.equal(settled.outcome, 1n);
  assert.equal(settled.size, units(entry.sz));
  assert.equal(settled.usd, units(entry.px) * units(entry.sz) / 100000000n);
  assert.equal(split.intent, submitted.intent);
  assert.equal(split.trigger, provider);
  assert.equal(split.protocol, settled.usd * 350n / 100000000n);
  assert.equal(split.reward, settled.usd * 150n / 100000000n);
  protocol += split.protocol;
  reward += split.reward;
  const state = await core(wallet, 'clearinghouseState');
  assert.deepEqual(state.assetPositions, []);
  assert.equal(units(state.marginSummary.accountValue), 0n);
  const ledger = await core(wallet, 'userNonFundingLedgerUpdates', { startTime: fills.at(-1).time });
  const { delta } = ledger.find(x => x.hash === row.withdraw);
  assert.equal(getAddress(delta.user), wallet);
  assert.equal(getAddress(delta.destination), owner);
  assert.equal(delta.token, 'USDC');
  returned += parseUnits(delta.amount, 6);
}
assert.deepEqual([canceled, closed, stopped, returned], [2, 8, 1, 29825456n]);
for (const [hash, recipient, amount] of [
  [report.protocolClaim, treasury, protocol], [report.providerClaim, provider, reward],
]) {
  const claim = event(await receipt(hash, recipient, report.zroMargin), report.zroMargin, 'RoyaltyClaimed');
  assert.equal(claim.recipient, recipient);
  assert.equal(claim.amount, amount);
}
console.log('998 verified 10 spot fills, 2 GTC cancellations, 6 ZRO entries, 8 reduce-only closes, claims and returns');
