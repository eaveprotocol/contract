// Recheck public HyperEVM receipts, Core fills and wallet settlement on 998.
// This script takes no signer and only uses read methods.
import { strict as assert } from 'node:assert';
import { ContractFactory, Interface, getAddress, parseUnits, toBeHex } from 'ethers';
import { testnetRpc } from '../scripts/v1-rpc.mjs';
import { limitedJSON } from '../lib/limits.mjs';
import { factoryABI, strategyABI, inspectDeployment, strategyAddress } from './published-unified/unified-client.mjs';
import { publishedContracts } from './published-998.mjs';
import { unifiedSources } from './published-unified/sources.mjs';
import { unifiedPins } from './published-unified/unified-pins.mjs';
import report from '../releases/unified-998.json' with { type: 'json' };

async function rpc(method, params = []) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await testnetRpc(method, params);
    } catch (error) {
      if (error.code !== 'RPC_LIMIT' || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 15000));
    }
  }
}

const artifacts = publishedContracts(unifiedSources);
const pins = unifiedPins(artifacts);
const { owner, provider, treasury, factory, child, spotWallet, perpWallet, transactions } = report;
assert.equal(report.chainId, 998);
assert.equal(await rpc('eth_chainId', []), '0x3e6');
assert.equal(new Set([owner, provider, treasury].map(getAddress)).size, 3);
const binding = await inspectDeployment({ request: ({ method, params }) => rpc(method, params) }, factory, pins);
const { spot, margin, reader, impl, tag } = binding;
assert.equal(strategyAddress(factory, impl, owner, 0), child);
const spotABI = new Interface(artifacts.UnifiedSpot.abi),
  marginABI = new Interface(artifacts.UnifiedMargin.abi);
const walletABI = new Interface(artifacts.EavefiHedgeWalletV1.abi);
const accountABI = new Interface(artifacts.EavefiSpotAccount.abi);
const receipts = {};
let gas = 0n;
const seen = new Set();
for (const [name, hash] of Object.entries(transactions)) {
  assert(!seen.has(hash));
  seen.add(hash);
  const r = await rpc('eth_getTransactionReceipt', [hash]);
  assert.equal(r.transactionHash, hash);
  assert.equal(r.status, '0x1', name);
  assert([owner, provider, treasury].includes(getAddress(r.from)));
  receipts[name === 'EaveStrategyFactory' ? 'EavefiStrategyFactory' : name] = r;
  gas += BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
}
assert.equal(gas, BigInt(report.gasWei));
for (const [name, address, args] of [
  ['EavefiStrategyFactory', factory, [998, reader, owner, treasury]],
  ['UnifiedSpot', spot, [factory]],
  ['UnifiedMargin', margin, [factory]],
]) {
  const r = receipts[name];
  assert.equal(getAddress(r.contractAddress), address);
  const tx = await rpc('eth_getTransactionByHash', [r.transactionHash]);
  const { abi, bytecode } = artifacts[name];
  assert.equal(tx.input, (await new ContractFactory(abi, bytecode).getDeployTransaction(...args)).data);
}
assert.equal(Number(receipts.EavefiStrategyFactory.blockNumber), Number(report.fromBlock));
function event(name, address, abi, kind) {
  const logs = receipts[name].logs.filter(
    (l) => getAddress(l.address) === address && l.topics[0] === abi.getEvent(kind).topicHash,
  );
  assert.equal(logs.length, 1, name + ' ' + kind);
  return abi.parseLog(logs[0]).args;
}
async function view(to, abi, method, ...args) {
  const data = abi.encodeFunctionData(method, args);
  const raw = await rpc('eth_call', [{ to, data }, tag]);
  return abi.decodeFunctionResult(method, raw);
}
const strategy = new Interface(artifacts.EavefiStrategy.abi);
const created = event('create', factory, factoryABI, 'StrategyCreated');
assert.equal(created.owner, owner);
assert.equal(created.strategy, child);
assert.notEqual(created.id, report.id);
assert.equal(event('update', factory, factoryABI, 'StrategyChanged').id, report.id);
assert.equal((await view(factory, factoryABI, 'ownerOf', child))[0], owner);
assert.equal((await view(child, strategyABI, 'status'))[0], 3n);
assert.equal((await view(child, strategyABI, 'cursor'))[0], 2n);
assert.equal((await view(child, strategyABI, 'revision'))[0], 2n);
assert.equal((await view(child, strategyABI, 'id'))[0], report.id);
assert.equal((await view(child, strategyABI, 'wallet', 0))[0], spotWallet);
assert.equal((await view(child, strategyABI, 'wallet', 1))[0], perpWallet);
const [plan] = await view(child, strategyABI, 'plan');
assert.equal(plan.trigger, provider);
const [group] = plan.stages;
assert.deepEqual(
  group.conditions.map((c) => [c[0], c.asset, c.field, c.above, c.value]),
  [
    [0n, 0n, 0n, true, 20000n * 10n ** 8n],
    [1n, 2n, 5n, false, 50n * 10n ** 8n],
  ],
);
assert.deepEqual(
  group.actions.map((a) => a.side),
  [0n, 3n],
);
for (const [index, [name, wallet, intent]] of [
  ['buy', spotWallet, report.intent],
  ['short', perpWallet, report.second],
].entries()) {
  const submitted = event(name, child, strategy, 'Submitted');
  assert.equal(submitted[0], intent);
  assert.equal(submitted[1], provider);
  assert.equal(submitted[2], wallet);
  assert.equal(getAddress(receipts[name].from), provider);
  const state = event(name + 'Settle', factory, factoryABI, 'StrategyChanged');
  assert.equal(state.state, index ? 3n : 1n);
  assert.equal(event(name + 'Settle', child, strategy, 'Reconciled')[1], 1n);
}

assert(BigInt(receipts.buySettle.blockNumber) < BigInt(receipts.short.blockNumber));
async function info(type, user) {
  const res = await fetch('https://api.hyperliquid-testnet.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type, user }),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  assert(res.ok);
  return limitedJSON(res);
}
const unit = (n) => parseUnits(n, 8);
for (const [account, side, intent, size] of [
  [spotWallet, 'B', report.intent, 8000000n],
  [perpWallet, 'A', report.second, 12000000n],
]) {
  assert.deepEqual(await info('openOrders', account), []);
  const fills = await info('userFills', account);
  const entries = fills.filter((f) => f.cloid === toBeHex(BigInt(intent) % 2n ** 128n, 16));
  assert(entries.every((f) => f.side === side));
  assert.equal(
    entries.reduce((sum, f) => sum + unit(f.sz), 0n),
    size,
  );
  if (account === perpWallet) {
    assert.deepEqual((await info('clearinghouseState', account)).assetPositions, []);
    assert.equal(
      fills.filter((f) => f.dir === 'Close Short').reduce((sum, f) => sum + unit(f.sz), 0n),
      size,
    );
    assert.equal((await view(account, walletABI, 'balances'))[3], 0n);
    assert.equal((await view(account, walletABI, 'pending'))[0], 0n);
  }
}
const [key] = await view(child, strategyABI, 'key', 0);
assert.equal(key, report.key);
for (const token of [0, 1105]) {
  assert.equal((await view(spotWallet, accountABI, 'inventory', token))[0], 0n);
  assert.equal((await view(spot, spotABI, 'pending', key, token))[0], 0n);
}
const fees = await view(spot, spotABI, 'fees', key, 0);
assert.deepEqual([...fees], [treasury, provider, 0n, 0n, true]);
const receipt = await view(margin, marginABI, 'receipts', report.second);
assert(receipt.settled && receipt.actual === 12000000n);
for (const addr of [owner, provider, treasury])
  assert.equal((await view(margin, marginABI, 'claimable', addr))[0], 0n);
const split = event('shortSettle', margin, marginABI, 'RevenueSplit');
assert.equal(split.trigger, provider);
assert.equal(split.protocol, (receipt.usd * 350n) / 100000000n);
assert.equal(split.reward, (receipt.usd * 150n) / 100000000n);
for (const [name, recipient, amount] of [
  ['OwnerClaim', owner, 7500n - split.protocol - split.reward],
  ['ProtocolClaim', treasury, split.protocol],
  ['ProviderClaim', provider, split.reward],
]) {
  const claim = event(name, margin, marginABI, 'RoyaltyClaimed');
  assert.equal(claim.recipient, recipient);
  assert.equal(claim.amount, amount);
}
const settled = event('buySettle', spot, spotABI, 'Settled');
assert.equal(settled.id, key);
assert.equal(settled.size, 8000000n);
for (const [label, dest, amount] of [
  ['Fee1', treasury, settled.protocol],
  ['Fee2', provider, settled.reward],
  ['SpotOut0', owner, 8084040n],
  ['SpotOut1105', owner, 7994400n],
]) {
  const sent = event(label, spot, spotABI, 'Sent');
  assert.equal(sent.to, dest);
  assert.equal(sent.amount, amount);
  assert.equal(sent.id, key);
  assert.equal(event(label + 'Ack', spot, spotABI, 'Debited').amount, amount);
}
assert.equal(event('PerpOut', perpWallet, walletABI, 'WithdrawalSubmitted').amountE6, 4009511n);
assert.equal(event('PerpAck', perpWallet, walletABI, 'WithdrawalAcknowledged').id, 1n);
const token = new Interface(['function allowance(address,address) view returns(uint256)']);
assert.equal((await view('0x2B3370eE501B4a559b57D449569354196457D8Ab', token, 'allowance', owner, margin))[0], 0n);
console.log('998 verified', seen.size, 'receipts, spot buy, short, reduce-only close, settlement and returns');
