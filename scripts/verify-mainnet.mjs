// Read-only verification of the published deployment, using the local compiler output.
import assert from 'node:assert/strict';
import record from '../releases/unified-999.json' with { type: 'json' };
import pins from '../releases/unified-999-pins.json' with { type: 'json' };
import { readRpc, review } from './unified-sign.mjs';

assert.equal(record.chainId, 999);
assert.equal(record.factory, pins.mainnet.factory);
assert.equal(record.fromBlock, pins.mainnet.fromBlock);
assert.equal(record.transactions.length, 5);
const hashes = record.transactions.map(item => item.hash);
const first = await readRpc('eth_getTransactionByHash', [hashes[0]]);
assert(first, 'Reader deployment not available from the mainnet RPC');
const nonce = Number(BigInt(first.nonce));
const result = await review(readRpc, { deployer: record.owner, nonce, hashes });
assert.deepEqual(result.verified, pins);
for (const [name, address] of Object.entries(result.binding)) {
  assert.equal(address, record[name], name);
}
for (const item of record.transactions) {
  const receipt = await readRpc('eth_getTransactionReceipt', [item.hash]);
  assert.equal(receipt.blockHash, item.blockHash, item.action);
  assert.equal(Number(BigInt(receipt.blockNumber)), item.block, item.action);
  assert.equal((receipt.contractAddress ?? receipt.to).toLowerCase(), item.address.toLowerCase(), item.action);
}
console.log('HyperEVM 999 verified ·', record.factory, '· five transactions, six contracts');
