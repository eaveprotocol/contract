// Local server only reads RPC. Signed block preferences go directly from the browser to Hyperliquid.
import { strict as assert } from 'node:assert';
import { getAddress } from 'ethers';
import { deploymentServer } from './sign/server.mjs';
import { readOnly, readState, receiptPair, quote } from './sign/review.mjs';
import { contracts, prepare, inventory } from './unified-mainnet.mjs';
import { unifiedPins } from './unified-pins.mjs';
import { checkRegistry, preflight, verifyCreation, verifyRuntime } from './unified-check-999.mjs';
import artifacts from '../dist/unified/contracts.json' with { type: 'json' };
import pins from '../dist/unified/pins.json' with { type: 'json' };
import manifest from '../dist/unified-999/manifest.json' with { type: 'json' };

assert.deepEqual(pins, unifiedPins(artifacts));
assert.deepEqual(manifest.artifacts, inventory(artifacts, pins));
assert(!artifacts.UnifiedSpot.abi.some(x => x.name === 'releaseShare'));

export const readRpc = readOnly(999);

export async function review(rpc, state) {
  const { hashes, deployer, step, nonce } = await readState(rpc, state, 999);
  const config = { chainId: 999, deployer, admin: deployer, nonce };
  const { binding, deployments, adminCall } = await prepare(config, artifacts);
  const result = { nonce, step, binding, request: null, verified: null };
  if (step === 0) await preflight(rpc, config, artifacts);
  if (step < 4) {
    for (const [i, hash] of hashes.entries()) {
      const { tx, receipt } = await receiptPair(rpc, hash);
      const item = deployments[i];
      verifyCreation(item, receipt, tx, hash);
      const pin = item.name === 'HyperEVMRead' ? pins.reader : pins[item.name];
      verifyRuntime(await rpc('eth_getCode', [item.address, 'latest']), pin);
    }
    const target = deployments[step].address;
    assert.equal(await rpc('eth_getCode', [target,'latest']), '0x', 'Address already deployed.');
    assert.equal(BigInt(await rpc('eth_getTransactionCount',[target,'latest'])), 0n);
  } else {
    const receipts = Object.fromEntries(contracts.map((name, i) => [name, hashes[i]]));
    if (step === 5) {
      const { tx, receipt } = await receiptPair(rpc, hashes[4]);
      assert(getAddress(tx.from) === deployer && getAddress(receipt.from) === deployer &&
        getAddress(tx.to) === binding.factory && getAddress(receipt.to) === binding.factory &&
        tx.input === adminCall.data && BigInt(tx.value) === 0n && BigInt(tx.chainId) === 999n &&
        BigInt(tx.nonce) === BigInt(nonce + 4), 'Module connection differs from plan.');
      result.verified = await checkRegistry(rpc, config, receipts, artifacts, pins, true);
      return result;
    }
    const checked = await checkRegistry(rpc, config, receipts, artifacts, pins, false);
    assert.deepEqual(checked.adminCall, adminCall);
  }
  return quote(rpc, result, 999, deployments, adminCall);
}

export function localServer(rpc = readRpc, walletCode, devnet) {
  return deploymentServer(999, rpc, review, walletCode, devnet);
}

export function launch(walletCode) {
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
  localServer(readRpc, walletCode).listen(18799, '127.0.0.1', () => console.log('Eavefi V1 · http://127.0.0.1:18799/'));
}
if (import.meta.main) launch();
