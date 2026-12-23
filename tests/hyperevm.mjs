// Execute the actual Solidity reader on both public RPCs in one eth_call per network. No signer or broadcast.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { AbiCoder, ContractFactory, Interface, ZeroAddress } from 'ethers';
import { config } from '../lib/config.mjs';
import { compile } from '../scripts/compile.mjs';
import { assets, precision } from '../lib/blocks.mjs';
import { display } from '../lib/decimal.mjs';
import { limitedJSON } from '../lib/limits.mjs';

export async function connect(c) {
  async function rpc(method, params = [], retries = 2) {
    const response = await fetch(c.rpc, {
      method: 'POST', redirect: 'error', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({jsonrpc:'2.0',id:1,method,params}), signal: AbortSignal.timeout(10000),
    });
    const result = await limitedJSON(response);
    assert.equal(result.jsonrpc, '2.0');
    assert.equal(result.id, 1);
    // A public RPC replica can trail the head by a block. Retry only that same pinned height.
    if (retries && method === 'eth_call' && result.error?.message?.startsWith('invalid block height:')) {
      await wait(500);
      return rpc(method, params, retries - 1);
    }
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    return result.result;
  }
  assert.equal(Number(await rpc('eth_chainId')), c.chainId);
  return rpc;
}

export async function readProbe({ ReadProbe, HyperEVMRead }, rpc, network, source = ZeroAddress) {
  const { data } = await new ContractFactory(ReadProbe.abi, ReadProbe.bytecode).getDeployTransaction(source);
  const iface = new Interface(HyperEVMRead.abi);
  const block = await rpc('eth_getBlockByNumber',['latest',false]);
  const call = tx => rpc('eth_call', [tx,block.number]);
  const output = iface.getFunction('readFor').outputs[0];
  // Public RPCs can execute against a newer header even when we send an explicit block tag.
  // Compare the timestamp to the exact context of this call, and reject stale observations.
  const [frame, scoped, spot, height, timestamp] = AbiCoder.defaultAbiCoder().decode(
    [iface.getFunction('read').outputs[0], output, output, 'uint256', 'uint256'], await call({data}),
  );
  assert.ok(height >= BigInt(block.number));
  assert.ok(timestamp >= BigInt(block.timestamp) && timestamp <= BigInt(block.timestamp) + 5n);
  assert.equal(frame.observed, timestamp);
  assert.ok(frame.sequence > 0n);
  // BTC mark + spot, ETH bid, HYPE funding (unavailable), SOL spread. Then SOL spot alone.
  for (const [sample, masks] of [[scoped, [9, 2, 4, 16]], [spot, [0, 0, 0, 8]]]) {
    assert.equal(sample.sequence, frame.sequence);
    assert.equal(sample.observed, frame.observed);
    for (const [i, mask] of masks.entries()) {
      const actual = sample.markets[i], all = frame.markets[i];
      assert.equal(actual.sizeDecimals, mask ? all.sizeDecimals : 0n);
      assert.equal(actual.maxLeverage, mask & (1 | 2 | 16) ? all.maxLeverage : 0n);
      assert.equal(actual.mark, mask & 1 ? all.mark : 0n);
      assert.equal(actual.bid, mask & (2 | 16) ? all.bid : 0n);
      assert.equal(actual.ask, mask & 16 ? all.ask : 0n);
      assert.equal(actual.funding, 0n);
      assert.equal(actual.fundingAvailable, false);
      assert.equal(actual.spotAvailable, Boolean(mask & 8) && all.spotAvailable);
      assert.equal(actual.availableSpot, mask & 8 ? all.availableSpot : 0n);
    }
  }
  const prices = {};
  for (const [i, name] of assets.entries()) {
    const m = frame.markets[i];
    const factor = 10n ** BigInt(precision[name]+2);
    assert.equal(m.sizeDecimals, BigInt(precision[name]));
    assert.ok(m.mark > 0n && m.bid > 0n && m.mark % factor === 0n && m.bid % factor === 0n);
    assert.ok(m.ask > m.bid && m.ask % factor === 0n);
    assert.ok(m.maxLeverage > 0n);
    assert.equal(m.fundingAvailable, false);
    assert.equal(m.spotAvailable, !(name === 'BTC' && network === 'testnet'));
    prices[name] = {mark:display(m.mark),bid:display(m.bid),ask:display(m.ask),maxLeverage:Number(m.maxLeverage)};
  }
  assert.equal((await rpc('eth_getBlockByNumber',[block.number,false])).hash, block.hash);
  return { requested: Number(block.number), evm: Number(height), hyperCore: Number(frame.sequence), prices };
}

if (import.meta.main) {
  const artifacts = compile(true);
  for (const network of ['testnet', 'mainnet']) {
    const rpc = await connect(config({ EAVE_NETWORK: network }));
    console.log(network, await readProbe(artifacts, rpc, network));
  }
}
