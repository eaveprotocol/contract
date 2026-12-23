import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import solc from 'solc';
import { AbiCoder, Interface, ZeroAddress, ZeroHash, keccak256, toBeHex, toQuantity } from 'ethers';
import { ABI, createFactoryTrigger, run, simulate } from './vendor/eavefi-trigger.mjs';

// Derive the ABI from the current source without recompiling EVM bytecode.
const file = 'contracts/EavefiSequence.sol';
const source = (f) => readFileSync(f.startsWith('@') ? 'node_modules/' + f : f, 'utf8');
const output = JSON.parse(solc.compile(JSON.stringify({
  language: 'Solidity', sources: { [file]: { content: source(file) } },
  settings: { outputSelection: { '*': { EavefiSequence: ['abi'], IEaveRead: ['abi'] } } },
}), { import: (f) => ({ contents: source(f) }) }));
for (const issue of output.errors ?? []) if (issue.severity === 'error') assert.fail(issue.formattedMessage);
const abi = new Interface(output.contracts[file].EavefiSequence.abi);
const readerAbi = new Interface(output.contracts['contracts/IEaveRead.sol'].IEaveRead.abi);
const reader = toBeHex(60, 20).toLowerCase();
const event = abi.getEvent('StrategyRegistered');
const caller = toBeHex(10, 20), sequence = toBeHex(20, 20), owner = toBeHex(30, 20);
const id = toBeHex(89, 32);
const orderIntent = (stage, index) => keccak256(
  AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint8', 'uint8'], [id, stage, index]),
);
const scan = ['--sequence', sequence, '--caller', caller, '--from-block', '10'];
const head = () => ({ number: '0x100', hash: toBeHex(99, 32), timestamp: toQuantity(Math.floor(Date.now() / 1000)) });

test('standalone trigger kit selectors match the compiled interface', () => {
  assert.equal(ABI.registered, event.topicHash);
  assert.equal(ABI.changed, abi.getEvent('Changed').topicHash);
  assert.equal(ABI.triggerChanged, abi.getEvent('TriggerChanged').topicHash);
  assert.equal(ABI.boundary, abi.getFunction('boundary').selector);
  assert.equal(ABI.cancelled, abi.getEvent('StrategyCancelled').topicHash);
  assert.equal(ABI.updated, abi.getEvent('StrategyUpdated').topicHash);
  assert.equal(ABI.readFor, readerAbi.getFunction('readFor').selector);
  for (const name of ['reader', 'digest', 'allowedTrigger', 'progress', 'orderIntent', 'execute'])
    assert.equal(ABI[name], abi.getFunction(name).selector);
});

test('market data uses a single HyperEVM block tag and correct chain-specific perp IDs, without funding', async () => {
  for (const mainnet of [false, true]) {
    const block = head();
    const expected = mainnet ? [0, 1, 159, 5] : [3, 4, 135, 0];
    const seen = [];
    let height = 54321;
    const result = await run(mainnet ? ['--mainnet'] : [], async (method, params) => {
      if (method === 'eth_chainId') return mainnet ? '0x3e7' : '0x3e6';
      if (method === 'eth_getBlockByNumber') return block;
      assert.equal(method, 'eth_call');
      const [{ to, data }, tag] = params;
      assert.equal(tag, block.number);
      if (+to === 0x809) return toBeHex(height++, 32);
      if (+to === 0x806) {
        seen.push(+data);
        return toBeHex(123456, 32);
      }
      assert.equal(+to, 0x80e);
      assert.ok(expected.includes(+data));
      return AbiCoder.defaultAbiCoder().encode(['uint64', 'uint64'], [123455, 123460]);
    });
    assert.deepEqual(seen, expected);
    assert.equal(result.hyperCoreBlock, '54321');
    assert.equal(result.hyperCoreBlockEnd, '54322');
    assert.deepEqual(result.markets.map(m => m.mark), ['12345.6','1234.56','12.3456','12.3456']);
    assert.ok(result.markets.every(m => m.funding === null));
    assert.equal(result.markets[0].bid, '12345.5');
    assert.ok(result.markets.every(m => m.spread === '0.00404998'));
  }
});

test('wrong chain, stale block, and missing bid fail closed', async () => {
  await assert.rejects(run([], async () => '0x3e7'), /Chain/);
  await assert.rejects(run([], async m => m === 'eth_chainId' ? '0x3e6' : { ...head(), timestamp: '0x1' }), /time/);
  await assert.rejects(run([], async (m, p) => {
    if (m === 'eth_chainId') return '0x3e6';
    if (m === 'eth_getBlockByNumber') return head();
    if (+p[0].to === 0x80e) return toBeHex(1, 64);
    return toBeHex(10, 32);
  }), /quote/);
});

async function checkSimulation({
  allowed = ZeroAddress, state = 1, age = 60, stage = 0, index = 0, revert = false,
  expected = orderIntent(stage, index), returned = expected, price, quoteAge = 0, sizeDecimals,
  firstJoin = 0, secondJoin = 1, legacyReader = false,
  spreadIf = false, spreadLimit, spreadAbove = false, unsupported = false, ask = 100000000001,
} = {}) {
  const block = head(), expiry = +block.timestamp + age;
  const action = {
    asset: 0, ratio: 25, maxSize: 100000, maxUsd: 20_000_000_000, floor: 100_000_000, slippageBps: 25,
    hedge: toBeHex(50, 20), leverage: 2, budgetUsd: 10_000_000_000,
  };
  const stages = [
    [[[firstJoin,0,1,false,10_000_000_000_000],[1,2,0,true,1]], [action]],
    [[[0,1,0,true,100_000_000_001]], [
      { ...action, hedge: toBeHex(40, 20), leverage: 4, budgetUsd: 5_000_000_000 },
      { ...action, hedge: toBeHex(41, 20) },
    ]],
    [[[0,1,0,true,1],[secondJoin,0,2,true,0]], [{ ...action, hedge: toBeHex(42, 20) }]],
  ];
  if (spreadIf) stages[0][0][0] = [0, 0, 3, false, 10_000_000];
  if (spreadLimit != null) stages[1][0].push([1, 2, 3, spreadAbove, spreadLimit]);
  // Initial caller is owner. A subsequent change must override the registration event.
  const strategy = [owner, caller, expiry, 7, owner, stages];
  const encoded = AbiCoder.defaultAbiCoder().encode(abi.getFunction('digest').inputs, [strategy]);
  const log = { address: sequence, ...abi.encodeEventLog(event, [id, owner, encoded]) };
  if (firstJoin !== 0 || secondJoin !== 1 || unsupported) {
    const cached = await simulate(() => assert.fail('unsupported strategy reached RPC'), { sequence, id, encoded }, caller);
    assert.equal(cached.status, 'unsupported-conditions');
  }
  let resolutions = 0, executions = 0, quotes = 0;
  const result = await run(scan, async (method, params) => {
    if (method === 'eth_chainId') return '0x3e6';
    if (method === 'eth_blockNumber') return block.number;
    if (method === 'eth_getBlockByNumber') return block;
    if (method === 'eth_getLogs') {
      assert.deepEqual(params, [{ address: sequence, fromBlock: '0xa', toBlock: '0x6d', topics: [[event.topicHash, ABI.cancelled, ABI.updated]] }]);
      return [{ ...log, removed: true }, log];
    }
    assert.equal(method, 'eth_call');
    const [tx, tag] = params;
    assert.equal(tag, block.number);
    const selector = tx.data.slice(0, 10);
    if (selector === ABI.readFor) {
      quotes++;
      assert.equal(tx.to, reader);
      const masks = stage === 0 ? [2, 0, 1, 0] : [0, 1, spreadLimit ? 16 : 0, 0];
      assert.equal(tx.data, readerAbi.encodeFunctionData('readFor', [caller, masks]));
      const books = Array.from({ length: 4 }, () => [0, 0, 0, 0, 0, false, false, 0, 0]);
      books[2] = [1, 100000000000, 0, 0, 2, false, false, 10, ask];
      books[stage][stage === 0 ? 1 : 0] = price ?? stages[stage][0][0][4];
      books[stage][4] = sizeDecimals ?? (stage === 0 ? 5 : 4);
      const observed = +block.timestamp - quoteAge;
      if (legacyReader) return AbiCoder.defaultAbiCoder().encode(
        ['tuple(uint64,uint64,int64,uint64,uint8,bool,bool,uint8)[4]', 'uint64', 'uint64'],
        [books.map(book => book.slice(0, 8)), 123, observed],
      );
      return readerAbi.encodeFunctionResult('readFor', [[books, 123, observed]]);
    }
    assert.equal(tx.to, sequence);
    if (selector === ABI.reader) return abi.encodeFunctionResult('reader', [reader]);
    if (selector === ABI.allowedTrigger) return abi.encodeFunctionResult('allowedTrigger', [allowed]);
    if (selector === ABI.progress)
      return abi.encodeFunctionResult('progress', [state, stage, index, 0, 0, owner, caller, expiry]);
    if (selector === ABI.digest) {
      assert.equal(tx.data, abi.encodeFunctionData('digest', [strategy]));
      return id;
    }
    if (selector === ABI.orderIntent) {
      assert.equal(tx.data, abi.encodeFunctionData('orderIntent', [id, stage, index]));
      resolutions++;
      return expected;
    }
    executions++;
    assert.equal(resolutions, 1);
    assert.equal(tx.data, abi.encodeFunctionData('execute', [strategy, expected]));
    assert.equal(tx.from, caller);
    if (revert) throw Error('execution reverted');
    return returned;
  });
  assert.equal(result.results.length, 1);
  const [item] = result.results;
  const badQuote = price === 0 || quoteAge > 5 || quoteAge < 0 || sizeDecimals === 0;
  if (badQuote) assert.match(item.reason, /IF quote/);
  const oldReader = legacyReader && spreadLimit != null;
  if (oldReader) assert.match(item.reason, /spread/);
  assert.equal(quotes, ['simulated', 'not-simulated', 'waiting-if', 'waiting-and'].includes(item.status) ? 1 : 0);
  assert.equal(resolutions, !badQuote && !oldReader && ['simulated', 'not-simulated'].includes(item.status) ? 1 : 0);
  if (item.status === 'simulated') {
    assert.equal(item.intent, expected);
    assert.equal(item.stage, stage);
    assert.equal(item.action, index);
  }
  return [item.status, executions];
}

test('bounded discovery preserves v3 per-action leverage and budget for open and designated callers', async () => {
  assert.deepEqual(await checkSimulation(), ['simulated', 1]);
  assert.deepEqual(await checkSimulation({ allowed: caller }), ['simulated', 1]);
  assert.deepEqual(await checkSimulation({ revert: true }), ['not-simulated', 1]);
});

test('simulation binds the observed THEN and rejects stale, mismatched and zero intent IDs', async () => {
  assert.deepEqual(await checkSimulation({ stage: 1, index: 0 }), ['simulated', 1]);
  assert.deepEqual(await checkSimulation({ stage: 1, index: 1 }), ['simulated', 1]);
  assert.deepEqual(await checkSimulation({ stage: 1, returned: orderIntent(1, 1) }), ['not-simulated', 1]);
  assert.deepEqual(await checkSimulation({ returned: ZeroHash }), ['not-simulated', 1]);
  assert.deepEqual(await checkSimulation({ expected: ZeroHash }), ['not-simulated', 0]);
});

test('unauthorized, submitted, closed, expired and funding-dependent stages skip simulation', async () => {
  assert.deepEqual(await checkSimulation({ allowed: owner }), ['restricted', 0]);
  for (const state of [2, 3, 4, 5, 6, 7]) assert.deepEqual(await checkSimulation({ state }), ['inactive', 0]);
  assert.deepEqual(await checkSimulation({ age: 0 }), ['expired', 0]);
  assert.deepEqual(await checkSimulation({ stage: 2 }), ['funding-unavailable', 0]);
});

test('discovery and cached strategies reject legacy OR and invalid joins in any stage', async () => {
  for (const joins of [{ firstJoin: 2 }, { firstJoin: 1 }, { secondJoin: 2 }, { secondJoin: 0 }, { secondJoin: 3 }])
    assert.deepEqual(await checkSimulation(joins), ['unsupported-conditions', 0]);
});

test('spread uses both quotes in the shared IF and AND read before execute', async () => {
  for (const spreadLimit of [1, 10_000_000, 20_000_000_000]) {
    const args = { stage: 1, spreadLimit };
    assert.deepEqual(await checkSimulation(args), ['simulated', 1]);
    assert.deepEqual(await checkSimulation({ ...args, price: 1 }), ['waiting-if', 0]);
    assert.deepEqual(await checkSimulation({ ...args, revert: true }), ['not-simulated', 1]);
  }
  assert.deepEqual(await checkSimulation({ stage: 1, spreadLimit: 1, ask: 100000000011 }), ['waiting-and', 0]);
  for (const invalid of [
    { spreadIf: true }, { spreadLimit: 1, spreadAbove: true },
    { spreadLimit: 0 }, { spreadLimit: -1 }, { spreadLimit: 20_000_000_001 },
  ]) assert.deepEqual(await checkSimulation({ ...invalid, unsupported: true }), ['unsupported-conditions', 0]);
});

test('a legacy eight-word Book is usable only when no stage needs spread', async () => {
  for (const stage of [0, 1]) {
    const args = { stage, legacyReader: true };
    assert.deepEqual(await checkSimulation(args), ['simulated', 1]);
    assert.deepEqual(await checkSimulation({ ...args, spreadLimit: 10_000_000 }), ['not-simulated', 0]);
  }
});

test('only current stage conditions are queried before simulation, using inclusive fixed-point comparisons', async () => {
  assert.deepEqual(await checkSimulation({ price: 10_000_000_000_001 }), ['waiting-if', 0]);
  assert.deepEqual(await checkSimulation({ stage: 1, price: 100_000_000_000 }), ['waiting-if', 0]);
  assert.deepEqual(await checkSimulation({ quoteAge: 5 }), ['simulated', 1]);
  for (const invalid of [{ quoteAge: 6 }, { quoteAge: -1 }, { sizeDecimals: 0 }, { price: 0 }])
    assert.deepEqual(await checkSimulation(invalid), ['not-simulated', 0]);
});

test('factory watch | 100 strategies share a quote, misses cost no execute, capped rotation covers all matches', async () => {
  const factory = toBeHex(99, 20);
  const block = head(), expiry = Number(block.timestamp) + 3600;
  const lookup = new Map(), users = new Map(), seen = new Set();
  let marketReads = 0, executes = 0, widened = true, events = [], logReads = 0;
  const coder = AbiCoder.defaultAbiCoder();
  for (let n = 1; n <= 100; n++) {
    const account = toBeHex(n + 200, 20), strategyId = toBeHex(n, 32);
    const action = [2, 25, 100000000, 6000000000, 4800000000, 50, toBeHex(500+n,20), 10, 700000000];
    const conditions = [[0, 2, 0, true, 5000000000], [1, 2, 3, false, 10000000]];
    const policy = [account, account, expiry, n, ZeroAddress, [[conditions, [action]]]];
    const encoded = coder.encode(abi.getFunction('digest').inputs, [policy]);
    lookup.set(encoded, strategyId);
    users.set(strategyId, account);
    events.push({ address: sequence, blockNumber: block.number, logIndex: toQuantity(n),
      ...abi.encodeEventLog(event, [strategyId, account, encoded]) });
  }
  const rpc = async (method, params) => {
    if (method === 'eth_chainId') return '0x3e6';
    if (method === 'eth_getBlockByNumber') return block;
    if (method === 'eth_getLogs') {
      logReads++;
      assert.deepEqual(params[0].topics[0], [ABI.registered, ABI.cancelled, ABI.updated, ABI.changed, ABI.triggerChanged]);
      return events;
    }
    assert.equal(method, 'eth_call');
    const [{ data, to }, tag] = params;
    assert.equal(tag, block.number);
    if (to === factory) {
      assert.equal(data, ABI.sequence);
      return toBeHex(sequence, 32);
    }
    if (to === reader) {
      marketReads++;
      const [, masks] = readerAbi.decodeFunctionData('readFor', data);
      assert.deepEqual([...masks], [0n, 0n, 17n, 0n]);
      const books = Array.from({ length: 4 }, () => [0, 0, 0, 0, 0, false, false, 0, 0]);
      // Exactly 0.1% or one E8 tick over.
      books[2] = [5000000000, 4997500000, 0, 0, 2, false, false, 10, widened ? 5002500001 : 5002500000];
      return readerAbi.encodeFunctionResult('readFor', [[books, 123, block.timestamp]]);
    }
    assert.equal(to, sequence);
    const selector = data.slice(0, 10), args = '0x' + data.slice(10);
    if (selector === ABI.boundary) return toBeHex(factory, 32);
    if (selector === ABI.reader) return toBeHex(reader, 32);
    if (selector === ABI.digest) return lookup.get(args);
    if (selector === ABI.allowedTrigger) return ZeroHash;
    if (selector === ABI.progress) {
      const account = users.get(args);
      return abi.encodeFunctionResult('progress', [1, 0, 0, 0, 0, account, account, expiry]);
    }
    if (selector === ABI.orderIntent) return keccak256(args);
    assert.equal(selector, ABI.execute);
    executes++;
    const [strategy, intent] = abi.decodeFunctionData('execute', data);
    seen.add(strategy.nonce);
    return intent;
  };
  const monitor = createFactoryTrigger(rpc, { factory, caller, fromBlock: Number(block.number) });
  const missed = await monitor.tick();
  assert.equal(missed.tracked, 100);
  assert.equal(marketReads, 1);
  assert.equal(missed.matched, 0);
  assert.equal(executes, 0);
  widened = false;
  for (let i = 0; i < 7; i++) {
    const page = await monitor.tick();
    assert.equal(page.marketReads, 1);
    assert.equal(page.matched, 100);
    assert.equal(page.results.filter(row => row.status === 'simulated').length, i === 6 ? 4 : 16);
  }
  assert.equal(marketReads, 8);
  assert.equal(executes, 100);
  assert.equal(logReads, 1);
  assert.equal(seen.size, 100);
  block.hash = toBeHex(778, 32);
  events = [];
  const replay = await monitor.tick();
  assert.equal(replay.reorg, true);
  assert.equal(replay.tracked, 0);
  assert.equal(logReads, 2);
});
