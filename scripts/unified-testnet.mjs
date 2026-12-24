// Reuse the published V1 creation code, independently of the current Solidity build.
// Only the browser can request a transaction. Both RPC clients are read-only.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { AbiCoder, Interface, ZeroAddress, getAddress, getCreateAddress, id, sha256 } from 'ethers';
import release from '../releases/unified-999.json' with { type: 'json' };
import pins from '../releases/unified-999-pins.json' with { type: 'json' };
import { verifyRuntime } from './unified-check-999.mjs';
import { inspectDeployment } from './unified-client.mjs';
import { quote, readOnly, readState, receiptPair } from './sign/review.mjs';
import { deploymentServer } from './sign/server.mjs';

const coder = AbiCoder.defaultAbiCoder();
const feeToken = getAddress('0x2b3370ee501b4a559b57d449569354196457d8ab');
const writer = '0x3333333333333333333333333333333333333333';
const core = '0x0000000000000000000000000000000000000810';
const connect = new Interface(['function connect(address,address)']);
const templates = {
  HyperEVMRead: '0x9ac396b91b6993089f3b28f26ef61c8acbc6222c9ceb36f218b8bb3c0e8c8e77',
  EavefiStrategyFactory: '0xee4f175dbcc8ac2961a11dd70032ef9c9bdc9688b324560bc7ba1fc903091940',
  UnifiedSpot: '0x0e674f14dfcbc67dd8c998f15448a3ff2d1214162d4232f53cc15588baf31781',
  UnifiedMargin: '0xe46bb9f402034135dc071622fb227ef96591ac54085c5ad0211e5252269d2e2b',
};
const names = Object.keys(templates);

function constructorArgs({ chainId, reader, factory, owner, treasury }) {
  const module = coder.encode(['address'], [factory]).slice(2);
  const args = coder.encode(['uint256','address','address','address'], [chainId,reader,owner,treasury]);
  return ['', args.slice(2), module, module];
}

export async function loadRelease(rpc = readOnly(999)) {
  assert.equal(await rpc('eth_chainId'), '0x3e7');
  assert.equal(release.factory, pins.mainnet.factory);
  const suffixes = constructorArgs(release);
  const bytecode = {};
  for (const [i, name] of names.entries()) {
    const entry = release.transactions[i];
    const tx = await rpc('eth_getTransactionByHash', [entry.hash]);
    assert(tx && entry.action === name && tx.hash === entry.hash && tx.blockHash === entry.blockHash &&
      tx.to === null && BigInt(tx.chainId) === 999n && tx.input.endsWith(suffixes[i]), 'Unexpected V1 release');
    const init = tx.input.slice(0, tx.input.length - suffixes[i].length);
    assert.equal(sha256(init), templates[name], 'Creation code mismatch for ' + name);
    bytecode[name] = init;
  }
  return Object.freeze(bytecode);
}

function plan({ deployer, nonce }, bytecode, templates) {
  const names = Object.keys(templates);
  assert(Number.isSafeInteger(nonce) && nonce >= 0 && nonce <= Number.MAX_SAFE_INTEGER - 4);
  assert(BigInt(deployer) > 0xffffn && deployer !== feeToken && deployer !== writer);
  const addresses = names.map((_, i) => getCreateAddress({ from: deployer, nonce: nonce + i }));
  const [reader, factory, spot, margin] = addresses;
  const impl = getCreateAddress({ from: factory, nonce: 1 });
  const market = getCreateAddress({ from: spot, nonce: 1 });
  const binding = { reader, factory, spot, margin, impl, market };
  const suffixes = constructorArgs({ chainId: 998, reader, factory, owner: deployer, treasury: deployer });
  const base = { from: deployer, value: '0x0' };
  const deployments = names.map((name, i) => {
    assert.equal(sha256(bytecode[name]), templates[name]);
    const data = bytecode[name] + suffixes[i];
    assert((data.length - 2) / 2 <= 49152);
    return { name, address: addresses[i], request: { ...base, data } };
  });
  const adminCall = { ...base, to: factory, data: connect.encodeFunctionData('connect', [spot,margin]) };
  return { binding, deployments, adminCall };
}

async function prerequisites(rpc, deployer, tag) {
  const call = (to, data) => rpc('eth_call', [{ to, data }, tag]);
  assert.equal(await rpc('eth_getCode', [deployer, tag]), '0x', 'Expected a direct EOA deployer');
  assert.equal(await call(core, coder.encode(['address'], [deployer])),
    coder.encode(['bool'], [true]), 'Inactive Core account');
  assert(BigInt(await rpc('eth_getBalance', [deployer, tag])) > 0n, 'No deployment gas funds');
  assert.notEqual(await rpc('eth_getCode', [writer, tag]), '0x', 'CoreWriter missing');
  assert.equal(await call(feeToken, '0x313ce567'), coder.encode(['uint8'], [6]), 'Unexpected testnet USDC');
}

async function checkRegistry(rpc, binding, deployer, fromBlock, connected, tag) {
  const { factory, impl, reader, spot, margin, market } = binding;
  const check = async (to, field, value, type = 'address') => {
    const data = id(field + '()').slice(0,10);
    assert.equal(await rpc('eth_call', [{ to, data }, tag]), coder.encode([type], [value]), field);
  };
  for (const [field, value] of Object.entries({
    owner: deployer, treasury: deployer, pendingOwner: ZeroAddress, pendingTreasury: ZeroAddress,
    reader, implementation: impl, spot: connected ? spot : ZeroAddress, margin: connected ? margin : ZeroAddress,
  })) await check(factory, field, value);
  await check(factory, 'deploymentBlock', fromBlock, 'uint256');
  for (const to of [impl, spot, margin]) await check(to, 'registry', factory);
  await check(spot, 'market', market);
  await check(market, 'owner', factory);
  await check(margin, 'feeToken', feeToken);
  await check(margin, 'feePayer', factory);
  await check(margin, 'treasury', deployer);
}

export async function review998(rpc, input, bytecode) {
  return reviewTestnet(rpc, input, bytecode, { templates, pins, source: { sourceFactory: release.factory } });
}

// Release inputs are supplied by the local CLI only. The browser submits
// the deployer, nonce and transaction receipts, never a template or pin.
export async function reviewTestnet(rpc, input, bytecode, { templates, pins, source }) {
  const state = await readState(rpc, input, 998);
  const { deployer, nonce, hashes, step } = state;
  const { binding, deployments, adminCall } = plan(state, bytecode, templates);
  const result = { nonce, step, binding, request: null, verified: null };
  const tag = await rpc('eth_blockNumber');
  const block = () => rpc('eth_getBlockByNumber', [tag, false]);
  const head = await block();
  assert(head.number === tag && /^0x[0-9a-f]{64}$/.test(head.hash));
  if (!step) await prerequisites(rpc, deployer, tag);
  const runtime = {}, transactions = [];
  for (const [i, hash] of hashes.entries()) {
    const { tx, receipt } = await receiptPair(rpc, hash);
    const item = deployments[i];
    const request = item?.request ?? adminCall;
    assert(getAddress(tx.from) === deployer && getAddress(receipt.from) === deployer &&
      BigInt(tx.chainId) === 998n && BigInt(tx.nonce) === BigInt(nonce + i) &&
      tx.input === request.data && BigInt(tx.value) === 0n && BigInt(tx.blockNumber) <= BigInt(tag),
      'Transaction differs from testnet plan.');
    if (item) {
      assert(tx.to === null && receipt.to === null && getAddress(receipt.contractAddress) === item.address);
    } else {
      assert(getAddress(tx.to) === binding.factory && getAddress(receipt.to) === binding.factory);
    }
    transactions.push({ action: item?.name ?? 'connect', hash, block: Number(BigInt(tx.blockNumber)),
      blockHash: tx.blockHash, address: item?.address ?? binding.factory });
  }
  for (const [to, name, at] of [
    [binding.reader, 'reader', 1], [binding.factory, 'EavefiStrategyFactory', 2],
    [binding.impl, 'EavefiStrategy', 2], [binding.spot, 'UnifiedSpot', 3],
    [binding.market, 'UnifiedMarket', 3], [binding.margin, 'UnifiedMargin', 4],
  ]) {
    const code = await rpc('eth_getCode', [to, tag]);
    if (step < at) {
      assert.equal(code, '0x', 'Occupied deployment address');
      assert.equal(BigInt(await rpc('eth_getTransactionCount', [to, tag])), 0n, 'Address nonce in use');
    } else {
      runtime[to.toLowerCase()] = verifyRuntime(code, pins[name], name === 'UnifiedMarket' ? binding.spot : undefined);
    }
  }
  if (step >= 4) {
    const fromBlock = transactions[1].block;
    await checkRegistry(rpc, binding, deployer, fromBlock, step === 5, tag);
    if (step === 4) {
      assert.equal(await rpc('eth_call', [adminCall, tag]), '0x', 'Module connection simulation failed');
    } else {
      const checked = await inspectDeployment({ request: ({ method, params }) => rpc(method, params) },
        binding.factory, pins, 998);
      for (const [key, address] of Object.entries(binding))
        assert.equal(checked[key === 'factory' ? 'root' : key], address);
      result.verified = { chainId: 998, ...source, fromBlock, ...binding,
        owner: deployer, treasury: deployer, feeToken, runtime, transactions };
    }
  }
  assert.equal((await block()).hash, head.hash, 'Block changed. Check again.');
  assert.equal(await rpc('eth_chainId'), '0x3e6');
  return result.verified ? result : quote(rpc, result, 998, deployments, adminCall);
}

export function saveRelease(report) {
  const dir = new URL('../data/', import.meta.url);
  const file = new URL(report.accountModel === 1 ? 'account-998.json' : 'unified-998.json', dir);
  mkdirSync(dir, { recursive: true });
  if (existsSync(file)) {
    assert.deepEqual(JSON.parse(readFileSync(file)), report, 'Another verified 998 deployment is already saved.');
    return;
  }
  const temp = new URL(file.href + '.tmp');
  writeFileSync(temp, JSON.stringify(report, null, 2) + '\n');
  renameSync(temp, file);
  console.log('Verified testnet factory', report.factory);
}

if (import.meta.main) {
  const rpc = readOnly(998);
  assert.equal(await rpc('eth_chainId'), '0x3e6');
  const bytecode = await loadRelease();
  const review = async (rpc, input) => {
    const result = await review998(rpc, input, bytecode);
    if (result.verified) saveRelease(result.verified);
    return result;
  };
  deploymentServer(998, rpc, review).listen(18798, '127.0.0.1', () =>
    console.log('Eavefi V1 · HyperEVM testnet 998 · http://127.0.0.1:18798/'));
}
