// Read-only HyperEVM testnet check. No signature, registration, order or state overrides.
import assert from 'node:assert/strict';
import { AbiCoder, ContractFactory, Interface, getAddress, toBeHex, ZeroAddress } from 'ethers';
import { compile } from '../scripts/compile.mjs';
import { hedgePlan } from '../scripts/v1-hedge.mjs';
import { config } from '../lib/config.mjs';
import { fresh } from '../lib/network.mjs';
import { display, unit } from '../lib/decimal.mjs';
import { connect } from './hyperevm.mjs';

const network = config({ NODE_ENV: 'test', EAVE_NETWORK: 'testnet' });
assert.equal(network.chainId, 998);
const [engine, owner] = process.argv.slice(2).map(a => getAddress(a));
assert.ok(engine && owner && engine !== ZeroAddress && owner !== ZeroAddress, 'Provide ENGINE and OWNER');
const { StageReads, HyperEVMRead } = compile(false, { conditionProbe: true, log: console.error });
const rpc = await connect(network);
const block = await rpc('eth_getBlockByNumber', ['latest', false]);
const at = Number(block.timestamp);
const bid = (op, value) => ({ kind: 'if', asset: 'HYPE', field: 'bid', op, value });
const spread = value => ({ kind: 'and', asset: 'HYPE', field: 'spread', op: 'le', value });
const sell = { kind: 'then', asset: 'HYPE', leverage: 10, ratio: 25,
  limits: { maxSize: '1', floor: '48', maxUsd: '60', slippage: '0.5', budgetUsd: '7' } };
// Distinct placeholders only satisfy policy encoding. The probe never accesses order wallets.
const hedges = [1, 2, 3].map(i => toBeHex(0x10000 + i, 20));
const { message: { stages } } = hedgePlan({
  engine, owner, hedges, at, nonce: '123', plan: { version: 2, network: 'testnet', expiry: at + 3600,
    blocks: [bid('ge', '50.1'), spread('0.1'), sell, bid('le', '50'), sell, spread('0.05'), sell] },
}, at);
const { data } = await new ContractFactory(StageReads.abi, StageReads.bytecode).getDeployTransaction(engine, owner, stages);
const frameType = new Interface(HyperEVMRead.abi).getFunction('readFor').outputs[0];
const raw = await rpc('eth_call', [{ data }, block.number]);
const [height, frame, minimum, hits] = AbiCoder.defaultAbiCoder().decode(
  ['uint256', frameType, 'uint64', 'uint8'], raw);
assert.ok(height >= BigInt(block.number) && frame.sequence > 0n);
assert.ok(frame.observed >= BigInt(at) && frame.observed <= BigInt(at + 5));
assert.equal((await rpc('eth_getBlockByNumber', [block.number, false])).hash, block.hash);
fresh(Number(frame.observed) * 1000, Date.now(), network.maxAge);

const { bid: buy, ask, mark, availableSpot, spotAvailable, sizeDecimals } = frame.markets[2];
assert.ok(spotAvailable && ask > buy && buy > 0n && mark > 0n && minimum > 0n);
assert.equal(sizeDecimals, 2n);
const tight = cap => (ask - buy) * 200n * unit <= (ask + buy) * cap;
const a = buy >= 501n * unit / 10n, b = tight(unit / 10n);
const c = buy <= 50n * unit, d = tight(unit / 20n);
const predicates = [0n, 1n, 2n].map(i => Boolean(hits & (1n << i)));
assert.deepEqual(predicates, [a && b, c, c && d]);
const lot = unit / 100n;
const size = availableSpot / 4n / lot * lot;
const upper = size * buy / unit;
console.log(JSON.stringify({
  chainId: network.chainId, mode: 'eth_call, production predicates only', engine, owner,
  evmBlock: Number(height), hyperCoreBlock: Number(frame.sequence), observed: new Date(Number(frame.observed) * 1000).toISOString(),
  hype: { mark: display(mark), bid: display(buy), ask: display(ask), availableSpot: display(availableSpot) },
  conditions: { a, b, c, d }, stagePredicates: predicates, minimumUsd: display(minimum),
  spot25PctRounded: display(size), upperBoundUsdAtBid: display(upper), belowMinimumEvenAtBid: upper < minimum,
  transactionsSent: 0, ordersSent: 0,
}, null, 2));
