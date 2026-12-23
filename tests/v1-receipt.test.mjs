import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkReceipt } from '../scripts/v1-receipt.mjs';

const owner = '0x' + 'a'.repeat(40), wallet = '0x' + 'b'.repeat(40), hash = '0x' + 'c'.repeat(64);
const input = { owner, wallet, hash }, time = 1_800_000_000_000;
const now = () => time + 1;
const deposit = { type: 'internalTransfer', user: owner, destination: wallet, usdc: '2.0', fee: '1.0' };
const withdrawal = {
  type: 'send', user: wallet, destination: owner, sourceDex: 'spot', destinationDex: '', token: 'USDC',
  amount: '0.123456', usdcValue: '0.123456', fee: '0.0', feeToken: '', nativeTokenFee: '0.0', nonce: 1,
};
const row = delta => ({ time, hash, delta });
const read = (a, b = a) => checkReceipt(input, { now, info: ({ user }) => user === owner ? a : b });

test('receipt checks both accounts in one 24h window and returns only the requested USDC record', async () => {
  const calls = [];
  const result = await checkReceipt({ ...input, hash: '0x' + 'C'.repeat(64) }, {
    now, info(body) {
      calls.push(body);
      return [{ ...row(withdrawal), hash: '0x' + 'd'.repeat(64) }, structuredClone(row(deposit))];
    },
  });
  assert.deepEqual(calls, [owner, wallet].map(user => ({
    type: 'userNonFundingLedgerUpdates', user, startTime: now() - 86_400_000, endTime: now(),
  })));
  assert.deepEqual(result, { hash, time, direction: 'deposit', source: 'perps', gross: '2', fee: '1', net: '1' });
});

test('receipt distinguishes default perps and spot returns without rounding', async () => {
  for (const sourceDex of ['spot', '']) {
    assert.deepEqual(await read([row({ ...withdrawal, sourceDex })]), {
      hash, time, direction: 'withdrawal', source: sourceDex || 'perps', gross: '0.123456', fee: '0', net: '0.123456',
    });
  }
  assert.equal((await read([row({ ...deposit, usdc: '99999999999.000001' })])).net, '99999999998.000001');
});

test('invalid receipt requests never reach the network', async () => {
  let count = 0;
  for (const change of [
    { owner: '0x' + '0'.repeat(40) }, { wallet: '0x' + 'A'.repeat(40) }, { wallet: '0xBad' },
    { hash: '0x' + '0'.repeat(64) }, { hash: owner }, { hash: [hash] },
  ]) await assert.rejects(checkReceipt({ ...input, ...change }, { now, info: () => count++ }));
  assert.equal(count, 0);
});

test('missing, ambiguous, stale or inconsistent Core ledger records do not confirm', async () => {
  const r = row(deposit);
  for (const other of [null, [], [r, r], [{ ...r, time: time + 1 }], [row({ ...deposit, usdc: '3' })]])
    await assert.rejects(read([r], other));
  for (const t of [now() - 86_400_001, now() + 1, String(time)]) await assert.rejects(read([{ ...r, time: t }]));
});

test('receipt rejects unrelated transfers, unsupported fees, and malformed USDC amounts', async () => {
  for (const change of [
    { user: wallet }, { token: 'HYPE' }, { type: 'accountClassTransfer' }, { fee: '-1' }, { usdc: '0' },
    { fee: '2' }, { fee: '3' }, { fee: '0.00000001' }, { usdc: 3 }, { usdc: '3e5' }, { usdc: '184467440738' },
  ]) await assert.rejects(read([row({ ...deposit, ...change })]));
  for (const change of [
    { user: owner }, { destination: wallet }, { destinationDex: 'spot' }, { sourceDex: 'xyz' },
    { token: 'USDT' }, { feeToken: 'HYPE' }, { nativeTokenFee: '1' }, { usdcValue: '0.1' },
  ]) await assert.rejects(read([row({ ...withdrawal, ...change })]));
});
