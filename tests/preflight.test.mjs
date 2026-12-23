import assert from 'node:assert/strict';
import test from 'node:test';
import { quoteGas, walletAddress } from './testnet-preflight.mjs';
import { connect } from './hyperevm.mjs';

test('preflight accepts an optional public address only', () => {
  assert.equal(walletAddress(), null);
  const user = '0x' + '1'.repeat(40);
  assert.equal(walletAddress(user), user);
  for (const bad of ['', 'test.eth', '0x' + '0'.repeat(40), '0x' + '1'.repeat(64), ' ' + user]) {
    assert.throws(() => walletAddress(bad));
  }
});

test('preflight checks chain ID before reading accounts or simulating creation', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    assert.equal(JSON.parse(opts.body).method, 'eth_chainId');
    return Response.json({ jsonrpc: '2.0', id: 1, result: '0x3e7' });
  });
  await assert.rejects(connect({ rpc: 'https://example.org', chainId: 998 }));
  assert.equal(request.mock.callCount(), 1);
});

test('deployment estimates use exact wei and the appropriate block fee', () => {
  assert.deepEqual(quoteGas(3_000_000, '0x5f5e100', '0x1'), {
    gas: 3_000_000, requiresBigBlocks: false, gasPriceWei: '100000000', estimatedHype: '0.0003',
  });
  assert.deepEqual(quoteGas(3_000_001, '0x5f5e100', '0x1'), {
    gas: 3_000_001, requiresBigBlocks: true, gasPriceWei: '1', estimatedHype: '0.000000000003000001',
  });
  for (const units of [0, -1, 30_000_001]) assert.throws(() => quoteGas(units, 1, 1));
  assert.throws(() => quoteGas(1, 0, 1));
});
