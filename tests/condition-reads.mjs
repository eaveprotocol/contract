// Run with node tests/condition-reads.mjs from the repo root. Testnet public reads only.
import assert from 'node:assert/strict';
import { AbiCoder, Interface, getBytes } from 'ethers';
import { compile } from '../scripts/compile.mjs';
import { assets } from '../lib/blocks.mjs';
import { config } from '../lib/config.mjs';
import { display } from '../lib/decimal.mjs';
import { fresh } from '../lib/network.mjs';
import { connect } from './hyperevm.mjs';

// A nonzero join mask puts a legacy OR in at least one condition after the IF.
function verify(outcomes) {
  let index = 0, allowed = 0;
  for (let length = 1; length <= 4; length++) {
    for (let joins = 0; joins < 2 ** (length - 1); joins++) {
      for (let values = 0; values < 2 ** length; values++) {
        const allTrue = values === 2 ** length - 1;
        assert.equal(outcomes[index], Number(joins === 0 && allTrue), JSON.stringify({ length, joins, values }));
        allowed += outcomes[index++];
      }
    }
  }
  const truthTable = { cases: index, allowed, blocked: index - allowed };
  for (let i = 0; i < 16; i++) assert.equal(outcomes[index++], 1, 'inclusive comparison failed');
  for (const kind of ['IF missing', 'true AND missing', 'missing AND true'])
    assert.equal(outcomes[index++], 0, 'expected Blocked for funding ' + kind);
  assert.equal(outcomes[index++], 0, 'expected Blocked for an empty stage');
  for (const asset of assets) {
    assert.equal(outcomes[index++], 1, asset + ' spread at minimum passing maximum');
    assert.equal(outcomes[index++], 0, asset + ' spread one E8 unit below the required maximum');
  }
  assert.equal(index, outcomes.length);
  return { truthTable, equalityAllowed: 16, missingFundingBlocked: 3, emptyStageBlocked: 1, spreadChecks: 8, passed: index };
}

const chain = config({ NODE_ENV: 'test', EAVE_NETWORK: 'testnet' });
assert.equal(chain.chainId, 998);
const { ConditionReads, HyperEVMRead } = compile(false, { conditionProbe: true, log: console.error });
const data = ConditionReads.bytecode;
const frameType = new Interface(HyperEVMRead.abi).getFunction('readFor').outputs[0];
const rpc = await connect(chain);
const block = await rpc('eth_getBlockByNumber', ['latest', false]);
const raw = await rpc('eth_call', [{ data }, block.number]);
const [height, timestamp, frame, outcomes] = AbiCoder.defaultAbiCoder().decode(
  ['uint256', 'uint256', frameType, 'bytes'], raw,
);
assert.ok(height >= BigInt(block.number));
assert.ok(timestamp >= BigInt(block.timestamp) && timestamp <= BigInt(block.timestamp) + 5n);
assert.equal(frame.observed, timestamp);
assert.ok(frame.sequence > 0n);
assert.equal((await rpc('eth_getBlockByNumber', [block.number, false])).hash, block.hash);
fresh(Number(timestamp) * 1000, Date.now(), chain.maxAge);
const prices = Object.fromEntries(assets.map((asset, i) => {
  const { mark, bid, ask, fundingAvailable, spotAvailable } = frame.markets[i];
  assert.ok(mark > 1n && bid > 1n && mark < 10n ** 16n && bid < 10n ** 16n);
  assert.ok(ask > bid);
  assert.equal(fundingAvailable, false);
  assert.equal(spotAvailable, false);
  return [asset, { mark: display(mark), bid: display(bid), ask: display(ask) }];
}));
console.log(JSON.stringify({
  network: chain.chainName + ' testnet', chainId: chain.chainId,
  mode: 'eth_call, test-only ConditionHarness',
  evmBlock: Number(height), hyperCoreBlock: Number(frame.sequence),
  observed: new Date(Number(timestamp) * 1000).toISOString(),
  prices, ...verify(getBytes(outcomes)), transactionsSent: 0, ordersSent: 0,
}, null, 2));
