import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepare } from '../scripts/v1-wallet.mjs';

const args = ['--owner', '0x' + '1'.repeat(40), '--factory', '0x' + '2'.repeat(40)];

test('V1 requests reject ambiguous inputs, precision loss, unsupported chains and stale blocks', async () => {
  const artifacts = {};
  for (const options of [
    ['--deposit', '0'], ['--withdraw', '1'], ['--withdraw', '1', '--source', 'other'],
    ['--deposit', '1', '--deposit', '2'], ['--receipt', '0xab'], ['--ack', '2', '--receipt', '0x' + '1'.repeat(64)],
    ['--ack', '0'], ['--ack', '1', '--create'], ['--deposit', '1.9999999'], ['--deposit', '2e6'],
    ['--deposit', '1', '--source', 'perps'], ['--probe'], ['--deposit', '184467440737.095517'],
    ['--deposit', '3', '--withdraw', '1', '--source', 'spot'], ['--network', 'mainnet'],
  ]) await assert.rejects(prepare([...args, ...options], { artifacts, rpc: () => assert.fail() }), /npm run|Unknown option/);

  await assert.rejects(prepare(args, { artifacts, rpc: () => '0x3e7' }), /998/);
  const calls = [];
  await assert.rejects(prepare(args, { artifacts, rpc: method => {
    calls.push(method);
    return method === 'eth_chainId' ? '0x3e6' : { timestamp: '0x42' };
  } }));
  assert.deepEqual(calls, ['eth_chainId', 'eth_getBlockByNumber']);
});
