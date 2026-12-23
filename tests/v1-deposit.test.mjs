import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getAddress, ZeroAddress } from 'ethers';
import { depositAction } from '../scripts/v1-deposit.mjs';

const wallet = '0x' + 'ab'.repeat(20);
const input = {
  network: 'testnet',
  owner: '0x' + 'cd'.repeat(20),
  wallet: getAddress(wallet),
  amountE6: 2_000_000n,
  time: 1_800_000_000_123,
};

test('V1 personal Core deposit prepares only the unsigned usdSend fields for the selected network', () => {
  for (const [network, hyperliquidChain, signatureChainId] of [
    ['testnet', 'Testnet', '0x3e6'],
    ['mainnet', 'Mainnet', '0x3e7'],
  ]) {
    const action = depositAction({ ...input, network });
    assert.deepEqual(action, {
      type: 'usdSend', hyperliquidChain, signatureChainId, destination: wallet, amount: '2', time: input.time,
    });
    assert.deepEqual(JSON.parse(JSON.stringify(action)), action);
  }
});

test('V1 deposit formats the gross E6 amount exactly, including the largest Core E8 value', () => {
  for (const [amountE6, expected] of [
    [1n, '0.000001'],
    [450_000n, '0.45'],
    [1_000_001n, '1.000001'],
    [1_010_200n, '1.0102'],
    [184_467_440_737_095_516n, '184467440737.095516'],
  ]) assert.equal(depositAction({ ...input, amountE6 }).amount, expected);
});

test('V1 deposit rejects malformed addresses, invalid checksums, zero and self deposits', () => {
  const badChecksum = input.wallet.replace(/[A-F]/, letter => letter.toLowerCase());
  for (const key of ['owner', 'wallet']) {
    for (const bad of [undefined, ZeroAddress, wallet.slice(2), '0x123', badChecksum, wallet + 'ab'])
      assert.throws(() => depositAction({ ...input, [key]: bad }));
  }
  assert.throws(() => depositAction({ ...input, owner: wallet }));
});

test('V1 deposit has no implicit network or time and refuses unrepresentable amounts', () => {
  for (const network of ['Mainnet', 998, 'unknown', undefined])
    assert.throws(() => depositAction({ ...input, network }));
  for (const time of [0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1, '123', undefined])
    assert.throws(() => depositAction({ ...input, time }));
  for (const amountE6 of [0n, -1n, 184_467_440_737_095_517n, 1, '1', undefined])
    assert.throws(() => depositAction({ ...input, amountE6 }));
});
