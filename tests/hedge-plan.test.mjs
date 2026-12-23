import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Interface, TypedDataEncoder, ZeroAddress, id, toBeHex, toQuantity } from 'ethers';
import { hedgePlan, prepareHedge } from '../scripts/v1-hedge.mjs';

const at = 1_800_000_000;
const input = () => ({
  engine: toBeHex(21, 20), owner: toBeHex(22, 20), hedges: [toBeHex(23, 20)], nonce: '7', at,
  plan: {
    version: 2, expiry: at + 3600, network: 'testnet',
    blocks: [
      { kind: 'if', asset: 'HYPE', field: 'mark', op: 'ge', value: '50' },
      { kind: 'and', asset: 'HYPE', field: 'spread', op: 'le', value: '0.1' },
      { kind: 'then', asset: 'HYPE', leverage: 10, ratio: 25,
        limits: { maxSize: '1', floor: '48', maxUsd: '60', slippage: '0.5', budgetUsd: '7' } },
    ],
  },
});

test('V1 plan | domain, source, maximum approval and independent trigger are pinned', () => {
  const spec = input();
  const output = hedgePlan(spec, at);
  assert.equal(output.broadcast, false);
  assert.equal(output.domain.chainId, 998);
  assert.equal(output.message.owner, output.message.source);
  assert.equal(output.totalFeeLimitE6, 30_000n);
  assert.equal(output.id, TypedDataEncoder.hash(output.domain, output.types, output.message));
  assert.notEqual(hedgePlan({ ...spec, initialTrigger: toBeHex(39, 20) }, at).id, output.id);
  spec.plan.blocks[2].limits.budgetUsd = '5';
  assert.equal(hedgePlan(spec, at).totalFeeLimitE6, 17_412n + 7_462n);
});

test('V1 plan | AND after THEN carries all prior checks, a new IF starts fresh', () => {
  const spec = input();
  const [mark, spread, sell] = spec.plan.blocks;
  const bid = { kind: 'and', asset: 'HYPE', field: 'bid', op: 'ge', value: '49' };
  spec.hedges.push(toBeHex(24, 20), toBeHex(25, 20));
  spec.plan.blocks = [mark, spread, sell, bid, sell, { ...bid, kind: 'if' }, sell];
  const { message: { stages } } = hedgePlan(spec, at);
  const [first, extended, reset] = stages;
  assert.deepEqual(stages.map(s => s.conditions.length), [2, 3, 1]);
  assert.deepEqual(extended.conditions.slice(0, 2), first.conditions);
  assert.equal(extended.conditions[2].join, 1);
  assert.deepEqual(reset.conditions, [{ ...extended.conditions[2], join: 0 }]);
  assert.deepEqual(stages.map(s => s.actions[0].hedge), spec.hedges);
});

test('V1 plan | disallow expired, oversized, unrelated markets, invalid address and unsupported chain', async () => {
  for (const edit of [
    spec => spec.plan.expiry = at, spec => spec.plan.blocks[2].limits.maxUsd = '1001',
    spec => spec.plan.blocks[2].asset = 'ETH', spec => spec.owner = ZeroAddress,
    spec => spec.plan.network = 'mainnet', spec => spec.hedges = [spec.owner],
  ]) {
    const spec = input();
    edit(spec);
    assert.throws(() => hedgePlan(spec, at));
  }
  const artifacts = { EavefiCoreHedgeV1: { abi: new Interface(['constructor(address)']).fragments, bytecode: '0x00' } };
  await assert.rejects(prepareHedge(['--probe'], { artifacts, rpc: async () => '0x3e7' }), /998/);
  await assert.rejects(prepareHedge(['--deploy', ZeroAddress], { artifacts }));
  await assert.rejects(prepareHedge(['--deploy', '0x2B3370eE501B4a559b57D449569354196457D8Ab'], { artifacts }), /USDC/);
  const deploy = await prepareHedge(['--deploy', input().owner], { artifacts });
  assert.equal(deploy.treasury, input().owner);
  assert.equal(deploy.initBytes, 33);
  const sized = n => ({ EavefiCoreHedgeV1: { ...artifacts.EavefiCoreHedgeV1, bytecode: '0x'+'01'.repeat(n) } });
  const args = ['--deploy', input().owner];
  assert.equal((await prepareHedge(args, { artifacts: sized(49_152-32) })).remainingInitBytes, 0);
  await assert.rejects(prepareHedge(args, { artifacts: sized(49_152-31) }), /49,152/);
  assert.equal(deploy.broadcast, false);
  assert.match(deploy.factoryOwnerRule, /direct engine deployer/);
  await assert.rejects(prepareHedge(['--send'], { artifacts }));
});

test('V1 treasury | refuse mismatched engine, treasury or chain before preparing an owner call', async () => {
  const factory = toBeHex(1, 20), engine = toBeHex(2, 20), owner = toBeHex(3, 20);
  const args = ['--propose-treasury', factory, owner, toBeHex(5, 20)];
  await assert.rejects(prepareHedge(args, { rpc: async () => '0x3e7' }), /998/);
  for (const mismatch of ['boundary', 'treasury']) {
    const rpc = async (method, params) => {
      if (method === 'eth_chainId') return '0x3e6';
      if (method === 'eth_getBlockByNumber') return { number: '0x10', timestamp: toQuantity(Math.floor(Date.now()/1000)) };
      assert.equal(method, 'eth_call');
      const [{ to, data }, block] = params;
      assert.equal(block, '0x10');
      const values = to === factory ? { sequence: 2, owner: 3, treasury: 4, pendingTreasury: 0 }
        : { boundary: 1, treasury: 4, [mismatch]: 6 };
      assert.ok(to === factory || to === engine);
      const name = Object.keys(values).find(key => id(key + '()').slice(0, 10) === data);
      assert.ok(name, 'only getter calls are allowed');
      return toBeHex(values[name], 32);
    };
    await assert.rejects(prepareHedge(args, { rpc }), /engine connection/);
  }
});
