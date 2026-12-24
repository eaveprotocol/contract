// Recheck the registered release without starting the signer or submitting transactions.
import assert from 'node:assert/strict';
import release from '../releases/unified-v1-998.json' with { type: 'json' };
import { readOnly } from './sign/review.mjs';
import { loadRelease, review998 } from './unified-testnet.mjs';

const rpc = readOnly(998);
assert.equal(release.chainId, 998);
assert.equal(await rpc('eth_chainId'), '0x3e6');
const hashes = release.transactions.map(tx => tx.hash);
assert.equal(hashes.length, 5);
const first = await rpc('eth_getTransactionByHash', [hashes[0]]);
assert(first && first.hash === hashes[0], 'Missing market reader transaction');
const record = { deployer: release.owner, nonce: Number(BigInt(first.nonce)), hashes };
const result = await review998(rpc, record, await loadRelease());
assert.deepEqual(result.verified, release);
console.log('Verified HyperEVM 998 factory', release.factory, 'from block', release.fromBlock);
