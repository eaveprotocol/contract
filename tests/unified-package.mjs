// Offline ABI, release and rejection vectors. No signer, local EVM or network.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { AbiCoder, Interface, ZeroAddress, getAddress, sha256, toBeHex, zeroPadValue } from 'ethers';
import { inventory, prepare, feeToken, validate } from '../scripts/unified-mainnet.mjs';
import { checkRegistry, preflight, verifyCreation, verifyRuntime } from '../scripts/unified-check-999.mjs';
import { approval, inspectDeployment } from '../scripts/unified-client.mjs';
import artifacts from '../dist/unified/contracts.json' with { type: 'json' };
import pins from '../dist/unified/pins.json' with { type: 'json' };
import live from '../releases/unified-998.json' with { type: 'json' };

const config = {
  chainId: 999,
  nonce: 4,
  deployer: '0x' + '1'.repeat(40),
  admin: '0x' + '2'.repeat(40),
  treasury: '0x' + '4'.repeat(40),
};
const { binding, deployments, adminCall } = await prepare(config, artifacts);
const { factory, reader, impl, spot, market, margin } = binding;
const abi = new Interface(artifacts.EavefiStrategyFactory.abi);
const coder = AbiCoder.defaultAbiCoder();
const tag = '0x123',
  blockHash = toBeHex(66, 32);
const hashes = Object.fromEntries(deployments.map((d, i) => [d.name, toBeHex(i + 1, 32)]));
const receipts = {},
  txs = {};
for (const { name, request, address } of deployments) {
  const hash = hashes[name];
  const common = { from: config.deployer, to: null, blockNumber: tag, blockHash };
  receipts[hash] = { ...common, status: '0x1', transactionHash: hash, contractAddress: address };
  txs[hash] = { ...common, hash, input: request.data, value: '0x0', chainId: '0x3e7', nonce: request.nonce };
}
test('unsigned creation order, deployment size and domains', () => {
  const inv = inventory(artifacts, pins);
  assert.equal(inv.UnifiedSpot.runtimeBytes, (artifacts.UnifiedSpot.runtime.length - 2) / 2);
  assert.equal(new Set(Object.values(binding)).size, 6);
  for (const [i, d] of deployments.entries()) {
    assert.equal(d.request.chainId, 999);
    assert.equal(d.request.nonce, 4 + i);
    assert.equal(inv[d.name].initBytes, (d.request.data.length - 2) / 2);
    assert.equal(d.request.value, '0x0');
    assert(!('to' in d.request));
  }
  const args = deployments[1].request.data.slice(artifacts.EavefiStrategyFactory.bytecode.length);
  assert.equal('0x' + args, abi.encodeDeploy([999, reader, config.admin, config.treasury]));
  assert.equal(adminCall.data, abi.encodeFunctionData('connect', [spot, margin]));
  const plan = { expiry: 1, trigger: ZeroAddress, stages: [] };
  const domain = (chain) => approval(chain, factory, config.admin, spot, 1, plan).id;
  assert.notEqual(domain(998), domain(999));
  assert.throws(() => domain(1));
});
test('direct deployer receives protocol royalties by default and the constructor records the resolved address', async () => {
  const { treasury, ...input } = config;
  const prepared = await prepare(input, artifacts);
  assert.equal(prepared.config.treasury, input.deployer);
  assert.deepEqual(prepared, await prepare({ ...input, treasury: input.deployer }, artifacts));
  assert.equal(validate({ ...input, admin: input.deployer }).treasury, input.deployer);
  const data = prepared.deployments[1].request.data;
  assert.equal(data.slice(artifacts.EavefiStrategyFactory.bytecode.length),
    abi.encodeDeploy([999, reader, input.admin, input.deployer]).slice(2));
  assert.notEqual(data, deployments[1].request.data);
  assert.equal(validate(config).treasury, treasury);
  for (const bad of [null, '', ZeroAddress, undefined])
    assert.throws(() => validate({ ...input, treasury: bad }));
});
test('wrong chain, secret fields, testnet roles, stale nonce formats and reserved addresses are refused', () => {
  for (const changes of [
    { chainId: 998 },
    { nonce: -1 },
    { nonce: 1.1 },
    { nonce: '4' },
    { admin: ZeroAddress },
    { admin: config.treasury },
    { treasury: feeToken },
    { admin: live.owner },
    { deployer: live.provider },
    { treasury: live.treasury },
    { privateKey: 'forbidden' },
  ])
    assert.throws(() => validate({ ...config, ...changes }));
  assert.throws(() => inventory({ ...artifacts, HyperEVMRead: artifacts.EavefiStrategy }, pins));
});
test('changed creation payload, failed receipt, unexpected code or missing profile are refused', async () => {
  const item = deployments[0],
    hash = hashes[item.name],
    r = receipts[hash],
    tx = txs[hash];
  for (const change of [
    { nonce: 0 },
    { input: '0x' },
    { chainId: '0x3e6' },
    { value: '0x1' },
    { from: live.owner },
  ])
    assert.throws(() => verifyCreation(item, r, { ...tx, ...change }, hash));
  assert.throws(() => verifyCreation(item, { ...r, status: '0x0' }, tx, hash));
  assert.throws(() => verifyRuntime('0x6000', pins.reader));
  await assert.rejects(inspectDeployment(null, factory, pins, 999), /deployment mismatch/);
});
function responses(connected) {
  const values = new Map(),
    codes = {};
  for (const [address, name] of [
    [reader, 'HyperEVMRead'],
    [factory, 'EavefiStrategyFactory'],
    [impl, 'EavefiStrategy'],
    [spot, 'UnifiedSpot'],
    [market, 'UnifiedMarket'],
    [margin, 'UnifiedMargin'],
  ]) {
    const bytes = Buffer.from(artifacts[name].runtime.slice(2), 'hex');
    if (address === market)
      for (const [offset] of pins.UnifiedMarket.ranges)
        Buffer.from(zeroPadValue(spot, 32).slice(2), 'hex').copy(bytes, offset);
    codes[address] = '0x' + bytes.toString('hex');
  }
  function views(to, name, rows) {
    const abi = new Interface(artifacts[name].abi);
    for (const [method, value] of Object.entries(rows))
      values.set(to + abi.encodeFunctionData(method), abi.encodeFunctionResult(method, [value]));
  }
  views(factory, 'EavefiStrategyFactory', {
    reader,
    implementation: impl,
    deploymentBlock: 291,
    owner: config.admin,
    treasury: config.treasury,
    pendingOwner: ZeroAddress,
    pendingTreasury: ZeroAddress,
    spot: connected ? spot : ZeroAddress,
    margin: connected ? margin : ZeroAddress,
  });
  views(impl, 'EavefiStrategy', { registry: factory });
  views(market, 'UnifiedMarket', { owner: factory });
  views(spot, 'UnifiedSpot', { market, registry: factory });
  views(margin, 'UnifiedMargin', {
    registry: factory,
    feePayer: factory,
    feeToken,
    treasury: config.treasury,
  });
  const rpc = async (method, [x]) => {
    switch (method) {
      case 'eth_chainId':
        return '0x3e7';
      case 'eth_getBlockByNumber':
        return { number: tag, hash: blockHash };
      case 'eth_blockNumber':
        return tag;
      case 'eth_getCode':
        return codes[getAddress(x)];
      case 'eth_getTransactionReceipt':
        return receipts[x];
      case 'eth_getTransactionByHash':
        return txs[x];
      case 'eth_call':
        if (x.to === factory && x.data.startsWith(pins.EavefiStrategyFactory.prices)) {
          assert.equal(x.data,abi.encodeFunctionData('prices',[[0,1,159,5,10107],[3,3,3,3,2]]));
          return abi.encodeFunctionResult('prices',[1,1,Array.from({length:5},(_,i)=>[i===4?0:2,1,3])]);
        }
        if (x.to === feeToken) return toBeHex(6, 32);
        if (BigInt(x.to) === 0x810n) return toBeHex(1, 32);
        if (x.data === adminCall.data) {
          assert(!connected && x.from === config.admin);
          return '0x';
        }
        return values.get(getAddress(x.to) + x.data);
      default:
        assert.fail('Unexpected RPC ' + method);
    }
  };
  return { rpc, codes, values };
}
test('before-connect returns only the reviewed admin request and after-connect pins six full runtimes', async () => {
  const run = (rpc, connected) => checkRegistry(rpc, config, hashes, artifacts, pins, connected);
  const before = responses(false);
  assert.deepEqual(await run(before.rpc, false), { checkedAt: tag, adminCall });
  await assert.rejects(run(before.rpc, true));
  const after = responses(true);
  await assert.rejects(run(after.rpc, false));
  const profile = await run(after.rpc, true);
  assert.equal(profile.mainnet.fromBlock, 291);
  assert.equal(Object.keys(profile.mainnet.runtime).length, 6);
  assert.equal(profile.mainnet.runtime[reader.toLowerCase()], sha256(after.codes[reader]));
  const bytes = Buffer.from(after.codes[margin].slice(2), 'hex');
  bytes[pins.UnifiedMargin.ranges[0][0]] ^= 1;
  after.codes[margin] = '0x' + bytes.toString('hex');
  await assert.rejects(
    inspectDeployment({ request: ({ method, params }) => after.rpc(method, params) }, factory, profile, 999),
  );
  before.values.set(
    factory + abi.encodeFunctionData('treasury'),
    abi.encodeFunctionResult('treasury', [live.owner]),
  );
  await assert.rejects(run(before.rpc, false), /treasury/);
});

test('preflight refuses wrong network, pending nonce drift, occupied addresses and inactive accounts', async () => {
  const fixture =
    (override = {}) =>
    async (method, [x, y]) => {
      if (method === 'eth_getTransactionCount')
        return x === config.deployer ? (y === 'pending' ? (override.pending ?? 4) : 4) : 0;
      if (method === 'eth_getCode')
        return x === feeToken || x === '0x' + '3'.repeat(40) || x === override.occupied ? '0x6020' : '0x';
      if (method === 'eth_getBalance') return '0x5';
      if (method === 'eth_chainId') return override.chain ?? '0x3e7';
      if (method === 'eth_call' && override.inactive && x.to !== feeToken) return toBeHex(0, 32);
      return responses(false).rpc(method, [x, y]);
    };
  assert.deepEqual((await preflight(fixture(), config, artifacts)).binding, binding);
  const { treasury, ...defaults } = config;
  assert.deepEqual((await preflight(fixture(), defaults, artifacts)).binding, binding);
  for (const bad of [{ chain: '0x3e6' }, { pending: 5 }, { occupied: margin }, { inactive: true }])
    await assert.rejects(preflight(fixture(bad), config, artifacts));
});
