// Read-only integration on existing testnet deployments. Never request or submit a signature.
import assert from 'node:assert/strict';
import { Interface, ZeroAddress } from 'ethers';
import { funding, positions, prepareFeeAction, testnetRpc } from '../dist/v1/client.mjs';
import releases from '../dist/v1/hedges.json' with { type: 'json' };

const owner = '0x8AA81CCa514caAF9aC9167683d0218A11439fd52';
const factory = '0xFE758C1699D56a4536a24e1A16ca551e50afA1B2';
const input = { owner, factory, releases, limit: 1 };
assert.equal(await testnetRpc('eth_chainId', []), '0x3e6');
const page = await positions(input);
assert.equal(page.engine, '0xb01a7502E59aabeA87FB6AB5bcCEc1f3A6B5980E');
const fees = await funding(page);
assert.equal(fees.token, '0x2B3370eE501B4a559b57D449569354196457D8Ab');
assert(fees.balance >= 0n && fees.gas >= 0n && fees.spot >= 0n);
const abi = new Interface(['function approve(address,uint256)', 'function claimRoyalty()']);
for (const [method, amount] of [['revokeAllowance', fees.allowance], ['claimRoyalty', fees.claimable]]) {
  const action = { method, amount, engine: page.engine };
  if (!amount) {
    await assert.rejects(prepareFeeAction(input, action), /registered strategy/);
    continue;
  }
  const tx = await prepareFeeAction(input, action);
  const revoke = method === 'revokeAllowance';
  assert.deepEqual(tx, {
    chainId: '0x3e6', value: '0x0', from: owner, to: revoke ? fees.token : page.engine,
    data: revoke ? abi.encodeFunctionData('approve', [page.engine, 0n]) : abi.encodeFunctionData('claimRoyalty'),
  });
  await assert.rejects(prepareFeeAction(input, { ...action, engine: ZeroAddress }), /registered strategy/);
  await assert.rejects(prepareFeeAction(input, { ...action, amount: amount + 1n }), /registered strategy/);
}
console.log('998 read-only checks', { block: fees.block, allowance: fees.allowance, claimable: fees.claimable });
