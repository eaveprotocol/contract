import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { AbiCoder, ContractFactory, getCreateAddress, JsonRpcProvider, MaxUint256, TypedDataEncoder, ZeroAddress, ZeroHash } from 'ethers';
import { discover, simulate } from './vendor/eavefi-trigger.mjs';
import { compile } from '../scripts/compile.mjs';
import { types, policy } from '../lib/policy.mjs';
import { config } from '../lib/config.mjs';
import { precision, quote, leverageLimit } from '../lib/blocks.mjs';
import { fixed } from '../lib/decimal.mjs';
import { plan, pred, action, limits, frame } from './fixtures.mjs';
const c = config({ NODE_ENV: 'test' });
let deploy, deployer, treasury, partner, anvil, provider, owner, outsider, source, hedges;
let boundary, sequence, token, relay, domain, base;
const send = async (tx) => (await tx).wait();
const time = async () => Number((await provider.send('eth_getBlockByNumber', ['latest', false])).timestamp);
const wait = async (seconds) => {
  await provider.send('evm_increaseTime', [seconds]);
  await provider.send('evm_mine', []);
};
async function terminal() {
  const actual = await boundary.size();
  return send(boundary.finalizeAndDeliver(await boundary.last(), actual, (actual * (await boundary.price())) / 100000000n));
}
const sign = (s) => owner.signTypedData(domain, types, s);
function marketBooks() {
  return c.symbols.map((s) => ({
    mark: fixed(frame().markets[s].mark),
    bid: fixed(frame().markets[s].bid),
    ask: fixed(frame().markets[s].ask),
    funding: fixed('0.02'),
    availableSpot: fixed('10'),
    spotAvailable: true,
    fundingAvailable: true,
    sizeDecimals: precision[s],
    maxLeverage: leverageLimit(s, c),
  }));
}
async function set(overrides = {}, fail = false) {
  const {markets = marketBooks(), marketOverrides, ...account} = overrides;
  const now = await time();
  await send(
    boundary.configure(
      sequence.target,
      {
        sequence: now,
        observed: now,
        margin: fixed('500000'),
        complete: true,
        ownedAndLinked: true,
        isolatedAndEmpty: true,
        leverage: 1,
        maxNotionalAtLeverage: (1n << 64n) - 1n,
        maxFillPrice: (1n << 64n) - 1n, // mock quotes a 1% price band
        restrictedSignerApproved: true,
        bindingId: '0x' + '11'.repeat(32),
        royaltyBudget: 1_000_000_000n,
        ...account,
      },
      {markets, sequence: now, observed: now, ...marketOverrides},
      fail,
    ),
  );
}
async function make(
  p = plan([
    pred(),
    pred('and', 'HYPE', '0', 'funding', 'ge'),
    action('ETH', 25, limits),
    action('SOL', 50, limits),
    pred('if', 'SOL', '50', 'bid'),
    action('BTC', 25, limits),
  ]),
  initialTrigger,
) {
  return policy(p, c, {
    initialTrigger,
    owner: owner.address,
    source,
    hedges: hedges.slice(0, p.blocks.filter((b) => b.kind === 'then').length),
    now: await time(),
    nonce: 8n,
  });
}
async function expected(s) {
  const id = await sequence.digest(s);
  const { stage, action } = await sequence.progress(id);
  return sequence.orderIntent(id, stage, action);
}
async function register(s) {
  const id = await sequence.digest(s);
  assert.equal(id, TypedDataEncoder.hash(domain, types, s));
  await send(sequence.connect(owner).register(s, await sign(s)));
  return id;
}
before(async () => {
  const artifacts = compile(true);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const path =
    'node_modules/@foundry-rs/anvil-' +
    process.platform +
    '-' +
    (process.arch === 'x64' ? 'amd64' : process.arch) +
    '/bin/anvil' +
    (process.platform === 'win32' ? '.exe' : '');
  anvil = spawn(
    path,
    [
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--chain-id',
      '31337',
      '--hardfork',
      'cancun',
      '--mnemonic-random',
      '12',
      '--silent',
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const url = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 150; i++) {
    try {
      await fetch(url);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 30));
    }
  }
  provider = new JsonRpcProvider(url, 31337, {
    staticNetwork: true,
    pollingInterval: 10,
    cacheTimeout: -1,
    batchMaxCount: 1,
  });
  assert.equal(await provider.send('eth_chainId', []), '0x7a69');
  const accounts = await provider.listAccounts();
  owner = accounts[1];
  outsider = accounts[2];
  source = accounts[3].address;
  hedges = accounts.slice(4).map((a) => a.address);
  deploy = async (name, ...args) => {
    const { abi, bytecode } = artifacts[name];
    return (await new ContractFactory(abi, bytecode, accounts[0]).deploy(...args)).waitForDeployment();
  };
  boundary = await deploy('Boundary');
  deployer = accounts[0];
  partner = accounts[7];
  treasury = accounts[9];
  token = await deploy('QuoteToken', boundary.target, 6);
  relay = await deploy('TriggerRelay');
  sequence = (await deploy('EavefiSequence', boundary.target, boundary.target, treasury.address, token.target)).connect(partner);
  await send(boundary.approveFees(token.target, sequence.target, MaxUint256));
  domain = { name: 'Eave Sequence', version: '3', chainId: 31337, verifyingContract: sequence.target };
  base = await provider.send('evm_snapshot', []);
});
beforeEach(async () => {
  assert.equal(await provider.send('evm_revert', [base]), true);
  base = await provider.send('evm_snapshot', []);
  await set();
});
after(() => {
  provider?.destroy();
  anvil?.kill();
});
test('typed strategy binds all assets, ordering, terms, domain and owner', async () => {
  const s = await make(),
    sig = await sign(s);
  const reg = sequence.connect(owner).register.staticCall;
  for (const edit of [
    (x) => x.stages[0].actions.reverse(),
    (x) => (x.stages[0].conditions[0].asset = 1),
    (x) => (x.stages[0].actions[0].asset = 3),
    (x) => x.stages[0].actions[0].maxUsd++,
    (x) => x.stages[0].actions[0].leverage++,
    (x) => x.stages[0].actions[0].budgetUsd++,
    (x) => x.nonce++,
    (x) => x.expiry++,
    (x) => (x.initialTrigger = outsider.address),
  ]) {
    const changed = structuredClone(s);
    edit(changed);
    await assert.rejects(reg(changed, sig));
  }
  await assert.rejects(sequence.connect(outsider).register.staticCall(s, sig));
  await assert.rejects(reg(s, await owner.signTypedData({ ...domain, chainId: 99901 }, types, s)));
  for (const version of ['1', '2'])
    await assert.rejects(reg(s, await owner.signTypedData({ ...domain, version }, types, s)));
  const id = await register(s);
  await assert.rejects(sequence.connect(outsider).cancel.staticCall(id));
  await send(sequence.connect(owner).cancel(id));
  await assert.rejects(sequence.connect(owner).setTrigger.staticCall(id, outsider.address));
  await assert.rejects(reg(s, sig));
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  assert.equal(await sequence.reserved(source), ZeroHash);
});
test('distinct ordered intents and exact JS quotes; callbacks authorize at most one transition', async () => {
  const s = await make(),
    id = await register(s);
  const ids = new Set();
  for (const [i, asset] of ['ETH', 'SOL', 'BTC'].entries()) {
    if (i) {
      await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
      await wait(2);
      await set();
    }
    await send(sequence.execute(s, await expected(s)));
    const intent = await boundary.last();
    ids.add(intent);
    assert.equal(await boundary.asset(), BigInt(c.symbols.indexOf(asset)));
    assert.equal(await boundary.hedge(), hedges[i]);
    const q = quote(action(asset, i === 1 ? 50 : 25, limits), frame().markets[asset], '10');
    assert.equal(await boundary.price(), fixed(q.price));
    assert.equal(await boundary.size(), fixed(q.size));
    await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
    await assert.rejects(sequence.connect(owner).cancel.staticCall(id));
    await assert.rejects(sequence.connect(outsider).settle.staticCall(intent, 0, 0));
    await assert.rejects(boundary.finalizeAndDeliver.staticCall(intent, 1, fixed('1')));
    await assert.rejects(boundary.finalizeAndDeliver.staticCall(intent, fixed('10'), fixed('500000')));
    await terminal();
    await terminal();
    await assert.rejects(boundary.deliver.staticCall(intent, 0, 0));
  }
  assert.equal(ids.size, 3);
  assert.equal(await boundary.requests(), 3n);
  assert.equal((await sequence.progress(id)).state, 3n);
  await assert.rejects(sequence.releaseClosed.staticCall(id));
  await wait(2);
  await set({ isolatedAndEmpty: false });
  await assert.rejects(sequence.releaseClosed.staticCall(id));
  await set({ restrictedSignerApproved: false });
  await send(sequence.releaseClosed(id));
  assert.equal(await sequence.reserved(source), ZeroHash);
});
test('partial fills halt all later actions, no retry even after timeout', async () => {
  const s = await make(),
    id = await register(s);
  await send(sequence.execute(s, await expected(s)));
  await wait(3601);
  await assert.rejects(sequence.expire.staticCall(id));
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  await send(boundary.finalizeAndDeliver(await boundary.last(), fixed('1'), fixed('1500')));
  assert.equal(await sequence.claimable(partner.address), 225000n);
  assert.equal(await sequence.claimable(treasury.address), 525000n);
  assert.equal((await sequence.progress(id)).state, 4n);
  assert.equal(await sequence.reserved(source), id);
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  assert.equal(await boundary.requests(), 1n);
});
test('stale, unknown, occupied, unauthorized, missing margin or lane failure fail closed', async () => {
  const s = await make(),
    id = await register(s);
  for (const bad of [
    { observed: 0 },
    { marketOverrides: {observed: 0} },
    { marketOverrides: {sequence: 1} },
    { complete: false },
    { sequence: 0 },
    { ownedAndLinked: false },
    { isolatedAndEmpty: false },
    { leverage: 2 },
    { maxNotionalAtLeverage: 0 },
    { restrictedSignerApproved: false },
    { margin: 1 },
  ]) {
    await set(bad);
    await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  }
  await set({}, true);
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  assert.equal((await sequence.progress(id)).state, 1n);
  await set();
  await send(sequence.execute(s, await expected(s)));
  await send(boundary.finalizeAndDeliver(await boundary.last(), 0, 0));
  assert.equal(await sequence.reservedRoyalty(await boundary.last()), 0n);
  assert.equal(await sequence.availableRoyalty(), 1_893_750n);
  await send(boundary.reclaim(1_893_750n));
  assert.equal(await token.balanceOf(sequence.target), 0n);
  assert.equal(await sequence.claimable(partner.address), 0n);
  assert.equal(await sequence.claimable(treasury.address), 0n);
  assert.equal((await sequence.progress(id)).state, 5n);
  assert.equal(await sequence.reserved(source), ZeroHash);
});
test('an unsatisfied IF blocks execution through expiry even when AND matches', async () => {
  const s = await make(
    plan([pred('if', 'BTC', '40000'), pred('and', 'SOL', '50', 'bid', 'ge'), action('ETH', 50, limits)]),
  );
  const id = await register(s);
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  await wait(3620);
  await assert.rejects(sequence.connect(owner).setTrigger.staticCall(id, partner.address));
  await send(sequence.expire(id));
  assert.equal((await sequence.progress(id)).state, 7n);
  assert.equal(await boundary.requests(), 0n);
});
test('registration accepts any future signed uint64 expiry and rejects timestamps at or before the block', async () => {
  const now = await time();
  const strategy = await make();
  const reg = sequence.connect(owner).register;
  // Each policy has a valid signature, and every eth_call uses the same registration block.
  for (const expiry of [now - 1, now]) {
    const invalid = { ...strategy, expiry };
    await assert.rejects(reg.staticCall(invalid, await sign(invalid)), /Blocked/);
  }
  for (const expiry of [now + 1, (1n << 64n) - 1n]) {
    const valid = { ...strategy, expiry };
    assert.equal(await reg.staticCall(valid, await sign(valid)), await sequence.digest(valid));
  }
});
test('a long-lived strategy keeps its signed deadline across trigger changes and blocks orders at expiry', async () => {
  const start = (await time()) + 1;
  const s = { ...(await make()), expiry: start + 365 * 86400 + 123 };
  const id = await sequence.digest(s);
  await provider.send('evm_setNextBlockTimestamp', [start]);
  await send(sequence.connect(owner).register(s, await sign(s), { gasLimit: 2_000_000 }));
  assert.equal(await time(), start);
  await provider.send('evm_setNextBlockTimestamp', [s.expiry - 2]);
  await send(sequence.connect(owner).setTrigger(id, partner.address));
  assert.equal((await sequence.progress(id)).expiry, BigInt(s.expiry));

  // Refresh both feeds so stale input cannot mask a deadline regression.
  await provider.send('evm_setNextBlockTimestamp', [s.expiry - 1]);
  await set();
  assert.equal(await time(), s.expiry - 1);
  const intent = await expected(s);
  assert.equal(await sequence.execute.staticCall(s, intent), intent);
  await assert.rejects(sequence.expire.staticCall(id), /Blocked/);
  await provider.send('evm_setNextBlockTimestamp', [s.expiry]);
  await provider.send('evm_mine', []);
  assert.equal(await time(), s.expiry);
  await assert.rejects(sequence.execute.staticCall(s, intent), /Blocked/);
  await assert.rejects(sequence.connect(owner).setTrigger.staticCall(id, outsider.address), /Blocked/);
  await sequence.expire.staticCall(id);
  assert.equal(await boundary.requests(), 0n);
  assert.equal(await sequence.pending(id), ZeroHash);
});
test('signed stages require exactly one leading IF and reject legacy OR at any position', async () => {
  const s = await make();
  const reg = sequence.connect(owner).register.staticCall;
  assert.equal(await reg(s, await sign(s)), await sequence.digest(s));
  for (const [stage, index, join] of [[0, 0, 1], [0, 0, 2], [0, 1, 0], [0, 1, 2], [0, 1, 255], [1, 0, 1], [1, 0, 2]]) {
    const bad = structuredClone(s);
    bad.stages[stage].conditions[index].join = join;
    await assert.rejects(reg(bad, await sign(bad)), /Blocked/);
  }
  const missing = structuredClone(s);
  missing.stages[0].conditions = [];
  await assert.rejects(reg(missing, await sign(missing)), /Blocked/);
});
test('malformed signed groups, repeated hedge accounts and over-allocation revert on chain', async () => {
  for (const edit of [
    (s) => (s.initialTrigger = sequence.target),
    (s) => (s.stages[0].actions[1].hedge = hedges[0]),
    (s) => (s.stages[0].actions[0].maxSize = 1n),
    (s) => (s.stages[0].actions[0].slippageBps = 101),
    (s) => {
      s.stages[0].actions[0].asset = 3;
      s.stages[0].actions[1].ratio = 100;
    },
  ]) {
    const s = await make();
    edit(s);
    await assert.rejects(sequence.connect(owner).register.staticCall(s, await sign(s)));
  }
});

test('execution rechecks the signed predicates against the adapter, including equality', async () => {
  const s = await make(plan([
    pred('if', 'BTC', '45000', 'mark'),
    pred('and', 'ETH', '1500', 'bid', 'ge'),
    pred('and', 'HYPE', '0', 'funding', 'ge'),
    action('SOL', 25, limits),
  ]));
  await register(s);
  for (const [asset, field, value] of [
    ['BTC', 'mark', '45000.01'],
    ['ETH', 'bid', '1499.99'],
    ['HYPE', 'funding', '-0.00000001'],
  ]) {
    const markets = marketBooks();
    markets[c.symbols.indexOf(asset)][field] = fixed(value);
    await set({ markets });
    await assert.rejects(sequence.connect(outsider).execute.staticCall(s, await expected(s)), /Blocked/);
  }
  assert.equal(await boundary.requests(), 0n);
  const markets = marketBooks();
  markets[c.symbols.indexOf('HYPE')].funding = 0n;
  await set({ markets });
  await send(sequence.connect(outsider).execute(s, await expected(s)));
  assert.equal(await boundary.requests(), 1n);
});

test('a new caller discovers and executes an open strategy from chain logs, once per intent', async () => {
  const s = await make();
  assert.equal(s.initialTrigger, ZeroAddress);
  const id = await register(s);
  assert.equal(await sequence.allowedTrigger(id), ZeroAddress);
  const [event] = await sequence.queryFilter(sequence.filters.StrategyRegistered(id, owner.address));
  const [discovered] = AbiCoder.defaultAbiCoder().decode(
    sequence.interface.getFunction('digest').inputs, event.args.encodedStrategy,
  ).toArray(true);
  assert.equal(await sequence.digest(discovered), id);
  await send(sequence.connect(outsider).execute(discovered, await expected(discovered)));
  assert.equal(await sequence.intentTrigger(await boundary.last()), outsider.address);
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  assert.equal(await boundary.requests(), 1n);
});

test('only the strategy owner can replace an exclusive caller or reopen execution', async () => {
  await assert.rejects(make(undefined, '0x1234'));
  const s = await make(undefined, partner.address);
  const id = await register(s);
  assert.equal(await sequence.allowedTrigger(id), partner.address);
  const setTrigger = sequence.connect(owner).setTrigger;
  await assert.rejects(setTrigger.staticCall(ZeroHash, partner.address));
  await assert.rejects(setTrigger.staticCall(id, sequence.target));
  for (const user of [deployer, treasury, outsider, partner]) {
    await assert.rejects(sequence.connect(user).setTrigger.staticCall(id, ZeroAddress));
  }
  for (const user of [owner, deployer, outsider]) {
    await assert.rejects(sequence.connect(user).execute.staticCall(s, await expected(s)), /UnauthorizedTrigger/);
  }
  await sequence.execute.staticCall(s, await expected(s));
  await send(setTrigger(id, outsider.address));
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  await sequence.connect(outsider).execute.staticCall(s, await expected(s));
  await send(setTrigger(id, ZeroAddress));
  assert.equal(await sequence.allowedTrigger(id), ZeroAddress);
  await send(sequence.execute(s, await expected(s)));
  assert.equal(await sequence.intentTrigger(await boundary.last()), partner.address);
});

test('trigger updates are discoverable and isolated to a single strategy by the same owner', async () => {
  const p = plan([pred(), action('ETH', 25, limits)]);
  const first = await make(p, partner.address);
  const second = policy(p, c, {
    owner: owner.address,
    source: hedges[1],
    hedges: [hedges[2]],
    now: await time(),
    nonce: 9n,
    initialTrigger: partner.address,
  });
  const firstId = await register(first), secondId = await register(second);
  await send(sequence.connect(owner).setTrigger(firstId, outsider.address));
  const [changed] = await sequence.queryFilter(sequence.filters.TriggerChanged(firstId));
  assert.equal(changed.args.previous, partner.address);
  assert.equal(changed.args.current, outsider.address);
  assert.equal(await sequence.allowedTrigger(secondId), partner.address);
  await assert.rejects(sequence.connect(outsider).execute.staticCall(second, await expected(second)));
  await send(sequence.execute(second, await expected(second)));
});

test('a designated contract is the direct caller and can claim its own reward', async () => {
  const s = await make(undefined, relay.target);
  await register(s);
  await assert.rejects(sequence.connect(deployer).execute.staticCall(s, await expected(s)));
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  await send(relay.execute(sequence.target, s, await expected(s)));
  assert.equal(await sequence.intentTrigger(await boundary.last()), relay.target);
  await send(boundary.finalizeAndDeliver(await boundary.last(), await boundary.size(), fixed('3750')));
  assert.equal(await sequence.claimable(deployer.address), 0n);
  assert.equal(await sequence.claimable(relay.target), 562500n);
  await send(relay.claim(sequence.target));
  assert.equal(await token.balanceOf(relay.target), 562500n);
});

test('changing the trigger during submission preserves the winner and applies to the next order', async () => {
  const s = await make(), id = await register(s);
  await send(sequence.execute(s, await expected(s)));
  const intent = await boundary.last();
  await send(sequence.connect(owner).setTrigger(id, outsider.address));
  assert.equal(await sequence.intentTrigger(intent), partner.address);
  assert.equal(await sequence.allowedTrigger(id), outsider.address);
  await assert.rejects(sequence.connect(outsider).execute.staticCall(s, await expected(s)));
  await send(boundary.finalizeAndDeliver(intent, await boundary.size(), fixed('3750')));
  assert.equal(await sequence.claimable(partner.address), 562500n);
  assert.equal(await sequence.claimable(outsider.address), 0n);
  await wait(2);
  await set();
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  await send(sequence.connect(outsider).execute(s, await expected(s)));
  assert.equal(await sequence.intentTrigger(await boundary.last()), outsider.address);
});

test('the fee token must represent both royalty shares on a minimum-size full fill', async () => {
  const deployWith = async digits => {
    const fee = await deploy('QuoteToken', boundary.target, digits);
    return deploy('EavefiSequence', boundary.target, boundary.target, treasury.address, fee.target);
  };
  await assert.rejects(deployWith(2), { code: 'CALL_EXCEPTION' });
  const coarse = await deployWith(3);
  assert.deepEqual([...await coarse.royaltyAmounts(await coarse.MIN_ORDER_USD())], [3n, 1n]);
  const precise = await deployWith(18);
  assert.deepEqual([...await precise.royaltyAmounts(await precise.MIN_ORDER_USD())],
    [3_500_000_000_000_000n, 1_500_000_000_000_000n]);
});

test('royalties use 0.035% and 0.015% of fill notional with independent rounding and no minimum', async () => {
  for (const [usd, protocol, trigger] of [
    ['10000', 3500000n, 1500000n],
    ['0.00000001', 0n, 0n],
    ['0.005', 1n, 0n],
    ['123.45678901', 43209n, 18518n],
  ]) {
    assert.deepEqual([...await sequence.royaltyAmounts(fixed(usd))], [protocol, trigger]);
  }
});

test('only an authenticated fill within signed bounds can fund a single claim for each recipient', async () => {
  const s = await make();
  await register(s);
  await send(sequence.execute(s, await expected(s)));
  const intent = await boundary.last(), amount = await boundary.size();
  const notional = fixed('3750'), minimum = (await boundary.price()) * amount / 100000000n;
  const balance = await token.balanceOf(boundary.target);
  await assert.rejects(sequence.settle.staticCall(intent, amount, notional));
  await assert.rejects(boundary.deliver.staticCall(intent, amount, notional));
  await assert.rejects(boundary.deliver.staticCall(intent, 0, 0));
  await send(boundary.recordResult(intent, true, amount, notional));
  await assert.rejects(boundary.deliver.staticCall(intent, amount, notional - 1n));
  await assert.rejects(boundary.finalizeAndDeliver.staticCall(intent, 0, notional));
  await assert.rejects(boundary.finalizeAndDeliver.staticCall(intent, amount, 0));
  await assert.rejects(boundary.finalizeAndDeliver.staticCall(intent, amount, minimum - 1n));
  await assert.rejects(boundary.deliver.staticCall(intent, amount, fixed(limits.maxUsd) + 1n));
  await send(boundary.deliver(intent, amount, notional));
  await send(boundary.deliver(intent, amount, notional));
  await assert.rejects(boundary.deliver.staticCall(intent, amount, notional + 1n));
  assert.equal(await token.balanceOf(boundary.target), balance);
  const unused = 1_893_750n - 1_875_000n;
  assert.equal(await sequence.reservedRoyalty(intent), 0n);
  assert.equal(await sequence.availableRoyalty(), unused);
  await assert.rejects(sequence.withdrawAvailable.staticCall(unused));
  await assert.rejects(boundary.reclaim.staticCall(unused + 1n));
  await send(boundary.reclaim(unused));
  assert.equal(await token.balanceOf(boundary.target), balance + unused);
  assert.equal(await sequence.claimable(partner.address), 562500n);
  assert.equal(await sequence.claimable(treasury.address), 1312500n);
  await assert.rejects(sequence.connect(outsider).claimRoyalty.staticCall());
  await send(sequence.claimRoyalty());
  await assert.rejects(sequence.claimRoyalty.staticCall());
  assert.equal(await token.balanceOf(partner.address), 562500n);
  await send(sequence.connect(treasury).claimRoyalty());
  assert.equal(await token.balanceOf(treasury.address), 1312500n);
  assert.equal(await token.balanceOf(sequence.target), 0n);
});

test('royalty budget, approval and exact tokens are required before any venue request', async () => {
  const s = await make(), id = await register(s);
  const before = await token.balanceOf(boundary.target);
  const blocked = async () => {
    await assert.rejects(send(sequence.execute(s, await expected(s), { gasLimit: 2_000_000 })));
    assert.equal(await boundary.requests(), 0n);
    assert.equal(await sequence.pending(id), ZeroHash);
    assert.equal((await sequence.progress(id)).state, 1n);
    assert.equal(await token.balanceOf(boundary.target), before);
    assert.equal(await token.balanceOf(sequence.target), 0n);
  };
  await set({ royaltyBudget: 1_893_749n });
  await blocked();
  await send(boundary.approveFees(token.target, sequence.target, 1_893_749n));
  await set();
  await blocked();
  await send(boundary.approveFees(token.target, sequence.target, MaxUint256));
  await send(token.configureTransfers(false, true));
  await set();
  await blocked();
  await send(token.configureTransfers(false, false));
  await set({}, true); // adapter rejects the venue request: even the deposit rolls back
  await blocked();
  await set({ royaltyBudget: 1_893_750n });
  await send(sequence.execute(s, await expected(s)));
  const intent = await boundary.last();
  assert.equal(await sequence.reservedRoyalty(intent), 1_893_750n);
  assert.equal(await token.balanceOf(sequence.target), 1_893_750n);
  await assert.rejects(boundary.reclaim.staticCall(1n));
  assert.equal(await boundary.requests(), 1n);
});

test('an approved budget without sufficient adapter tokens cannot place an order', async () => {
  // The adapter starts with 1,000,000 tokens. The signed cap would require 1,050,000.
  const p = plan([pred(), action('ETH', 25, { ...limits, maxSize: '1400000', maxUsd: '2100000000' })]);
  const s = await make(p);
  const markets = marketBooks();
  markets[1].availableSpot = fixed('5600000');
  await set({ markets, margin: fixed('2100000000'), royaltyBudget: MaxUint256 });
  const id = await register(s);
  await assert.rejects(send(sequence.execute(s, await expected(s), { gasLimit: 2_000_000 })));
  assert.equal(await sequence.pending(id), ZeroHash);
  assert.equal((await sequence.progress(id)).state, 1n);
  assert.equal(await boundary.requests(), 0n);
  assert.equal(await sequence.availableRoyalty(), 0n);
  assert.equal(await token.balanceOf(sequence.target), 0n);
  assert.equal(await token.balanceOf(boundary.target), 1_000_000_000_000n);
});

test('post-submit token outage never reverts a fill or loses a claim; no allowance needed at settlement', async () => {
  const s = await make(), id = await register(s);
  await send(sequence.execute(s, await expected(s)));
  const intent = await boundary.last(), amount = await boundary.size();
  await send(boundary.approveFees(token.target, sequence.target, 0));
  await send(token.configureTransfers(true, false));
  await send(boundary.finalizeAndDeliver(intent, amount, fixed('3750')));
  assert.equal((await sequence.progress(id)).state, 1n);
  assert.equal(await sequence.pending(id), ZeroHash);
  assert.equal((await sequence.receipts(intent)).settled, true);
  assert.equal(await sequence.reservedRoyalty(intent), 0n);
  assert.equal(await sequence.claimable(partner.address), 562500n);
  assert.equal(await sequence.claimable(treasury.address), 1312500n);
  await assert.rejects(send(sequence.claimRoyalty({ gasLimit: 500000 })));
  await send(token.configureTransfers(false, true));
  await assert.rejects(send(sequence.claimRoyalty({ gasLimit: 500000 })));
  assert.equal(await sequence.claimable(partner.address), 562500n);
  await send(token.configureTransfers(false, false));
  await send(sequence.claimRoyalty());
  assert.equal(await token.balanceOf(partner.address), 562500n);
  await wait(2);
  await set();
  await assert.rejects(sequence.execute.staticCall(s, await expected(s))); // next order still needs the shortfall
  // The first order released 18,750 units. The second order needs 126,250.
  await send(boundary.approveFees(token.target, sequence.target, 107500n));
  await set();
  await send(sequence.execute(s, await expected(s)));
  assert.equal(await sequence.availableRoyalty(), 0n);
  assert.equal(await sequence.reservedRoyalty(await boundary.last()), 126250n);
  assert.equal(await token.balanceOf(sequence.target), 1438750n);
});

test('independent reservations cannot be withdrawn or reused across concurrent intents', async () => {
  const p = plan([pred(), action('ETH', 25, { ...limits, maxUsd: '3750' })]);
  const a = await make(p);
  const b = policy(p, c, { owner: owner.address, source: hedges[1], hedges: [hedges[2]], now: await time(), nonce: 9n });
  await register(a);
  await register(b);
  await send(sequence.execute(a, await expected(a)));
  const first = await boundary.last();
  await send(sequence.execute(b, await expected(b)));
  const second = await boundary.last();
  assert.equal(await token.balanceOf(sequence.target), 3_750_000n);
  await send(boundary.finalizeAndDeliver(second, 0, 0));
  // Reusable adapter credit must not bypass another hedge's budget.
  const next = policy(p, c, { owner: owner.address, source: hedges[1], hedges: [hedges[2]], now: await time(), nonce: 10n });
  await set({ royaltyBudget: 0 });
  await register(next);
  await assert.rejects(sequence.execute.staticCall(next, await expected(next)), /InvalidRoyalty/);
  await send(boundary.reclaim(1_875_000n));
  assert.equal(await sequence.reservedRoyalty(first), 1_875_000n);
  await assert.rejects(boundary.reclaim.staticCall(1n));
  await send(boundary.finalizeAndDeliver(first, fixed('2.5'), fixed('3750')));
  assert.equal(await sequence.availableRoyalty(), 0n);
  assert.equal(await token.balanceOf(sequence.target),
    (await sequence.claimable(partner.address)) + (await sequence.claimable(treasury.address)));
});

test('missing callback resolves only from the original authenticated terminal record, even after expiry', async () => {
  const s = await make(), id = await register(s);
  await send(sequence.execute(s, await expected(s)));
  const intent = await boundary.last();
  await wait(3601);
  await assert.rejects(sequence.reconcile.staticCall(intent));
  await send(boundary.recordResult(ZeroHash, true, 0, 0));
  await assert.rejects(sequence.reconcile.staticCall(intent));
  await send(boundary.recordResult(intent, false, 0, 0));
  await assert.rejects(sequence.reconcile.staticCall(intent));
  assert.equal(await sequence.reservedRoyalty(intent), 1_893_750n);
  await send(boundary.recordResult(intent, true, fixed('1'), fixed('1500')));
  await send(sequence.connect(outsider).reconcile(intent));
  await send(sequence.reconcile(intent));
  await send(boundary.finalizeAndDeliver(intent, fixed('1'), fixed('1500')));
  await assert.rejects(boundary.deliver.staticCall(intent, 0, 0));
  assert.equal((await sequence.progress(id)).state, 4n);
  assert.equal(await sequence.claimable(partner.address), 225000n);
  assert.equal(await sequence.claimable(treasury.address), 525000n);
  assert.equal(await sequence.availableRoyalty(), 1_143_750n);
  assert.equal(await boundary.requests(), 1n);
  await wait(2);
  await send(boundary.blockInspection(hedges[1])); // unused hedge must not block release
  await set({ ownedAndLinked: false, restrictedSignerApproved: false, complete: false });
  await assert.rejects(sequence.releaseClosed.staticCall(id));
  await set({ ownedAndLinked: false, restrictedSignerApproved: false, isolatedAndEmpty: false });
  await assert.rejects(sequence.releaseClosed.staticCall(id));
  await set({ ownedAndLinked: false, restrictedSignerApproved: false });
  await send(sequence.releaseClosed(id));
  for (const address of [source, ...hedges.slice(0,3)]) assert.equal(await sequence.reserved(address), ZeroHash);
});

test('only the current stage and current action require valid live markets', async () => {
  const p = plan([pred(), action('ETH', 25, limits), pred('if','SOL','50','bid'), action('HYPE',25,limits)]);
  const s = await make(p);
  const markets = marketBooks();
  markets[0].bid = 0n; // BTC is mark-only
  markets[3].mark = 0n; // SOL is bid-only
  await set({ markets });
  await register(s);
  markets[3].bid = 0n;
  markets[2].spotAvailable = false;
  markets[1].bid = 0n;
  await set({ markets });
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  markets[1].bid = fixed('1500');
  await set({ markets });
  await send(sequence.execute(s, await expected(s)));
  await terminal();
  await wait(2);
  await set({ markets });
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)));
  markets[2].spotAvailable = true;
  markets[3].bid = fixed('50');
  markets[0].mark = 0n;
  await set({ markets });
  await send(sequence.execute(s, await expected(s)));
  assert.equal(await boundary.requests(), 2n);
});

test('missing on-chain funding or spot blocks registration and execution even when IF matches', async () => {
  const s = await make();
  const required = [['HYPE', 'fundingAvailable'], ['ETH', 'spotAvailable']];
  for (const [asset, flag] of required) {
    const markets = marketBooks();
    markets[c.symbols.indexOf(asset)][flag] = false;
    await set({ markets });
    await assert.rejects(sequence.connect(owner).register.staticCall(s, await sign(s)), /Blocked/);
  }
  await set();
  await register(s);
  for (const [asset, flag] of required) {
    const markets = marketBooks();
    markets[c.symbols.indexOf(asset)][flag] = false;
    await set({ markets });
    await assert.rejects(sequence.execute.staticCall(s, await expected(s)), /Blocked/);
  }
  assert.equal(await boundary.requests(), 0n);
});

test('spread is a signed, positive AND maximum in E8 percentage points', async () => {
  const s = await make(plan([pred(), pred('and', 'ETH', '0.1', 'spread'), action('ETH', 25, limits)]));
  const [first, guard] = s.stages[0].conditions;
  assert.deepEqual(guard, { join: 1, asset: 1, field: 3, above: false, value: 10_000_000n });
  const reg = sequence.connect(owner).register.staticCall;
  for (const conditions of [
    [{ ...guard, join: 0 }],
    [first, { ...guard, join: 2 }],
    [first, { ...guard, above: true }],
    [first, { ...guard, field: 4 }],
    ...[-1n, 0n, 20_000_000_001n].map(value => [first, { ...guard, value }]),
  ]) {
    const invalid = structuredClone(s);
    invalid.stages[0].conditions = conditions;
    await assert.rejects(reg(invalid, await sign(invalid)), /Blocked/);
  }
  const signature = await sign(s);
  for (const value of [1n, 20_000_000_000n]) {
    guard.value = value;
    await assert.rejects(reg(s, signature), /Blocked/);
    await reg(s, await sign(s));
  }
});

test('spread guard validates both quotes on registration and execution and never rounds a miss down', async () => {
  const s = await make(plan([pred(), pred('and', 'SOL', '0.1', 'spread'), action('ETH', 25, limits)]));
  const markets = marketBooks(), sol = markets[3];
  sol.mark = 0n;
  sol.spotAvailable = false;
  sol.fundingAvailable = false;
  const bid = fixed('1999'), ask = fixed('2001'); // midpoint 2000, exactly 0.1%
  const missing = [[0n, ask], [bid, 0n], [bid, bid], [bid, bid - 1n]];
  async function update([b, a]) {
    sol.bid = b;
    sol.ask = a;
    await set({ markets });
  }
  for (const quotes of missing) {
    await update(quotes);
    await assert.rejects(sequence.connect(owner).register.staticCall(s, await sign(s)), /Blocked/);
  }
  // A valid but wide book permits registration, then blocks each attempt before dispatch.
  await update([bid, ask + 1n]);
  const id = await register(s), intent = await expected(s);
  for (const quotes of [...missing, [bid, ask + 1n], [bid - 1n, ask]]) {
    await update(quotes);
    await assert.rejects(sequence.execute.staticCall(s, intent), /Blocked/);
  }
  assert.equal(await sequence.pending(id), ZeroHash);
  assert.equal(await boundary.requests(), 0n);
  // The sum and products must also work for the full uint64 input range.
  await update([(1n << 64n) - 2n, (1n << 64n) - 1n]);
  assert.equal(await sequence.execute.staticCall(s, intent), intent);
  await update([bid, ask]);
  await send(sequence.execute(s, intent));
  assert.equal(await boundary.requests(), 1n);
});

test('price-only strategies need no funding field, missing spot on unrelated assets is allowed', async () => {
  const markets = marketBooks();
  for (const m of markets) m.fundingAvailable = false;
  markets[0].spotAvailable = false;
  await set({ markets });
  const s = await make(plan([pred(), action('ETH', 25, limits)]));
  await register(s);
  markets[1].spotAvailable = false;
  await set({ markets });
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)), /Blocked/);
  markets[1].spotAvailable = true;
  await set({ markets });
  await send(sequence.execute(s, await expected(s)));
  assert.equal(await boundary.requests(), 1n);
});

test('downloadable kit skips simulation unless IF and all ANDs pass on the same snapshot', async (t) => {
  const execute = sequence.interface.getFunction('execute').selector;
  const readFor = boundary.interface.getFunction('readFor').selector;
  let simulations = 0;
  const masks = [];
  const rpc = (method, params = []) => {
    if (method === 'eth_call') {
      const { data } = params[0];
      if (data.startsWith(execute)) simulations++;
      if (data.startsWith(readFor)) {
        const [address, fields] = boundary.interface.decodeFunctionData('readFor', data);
        assert.equal(address, source);
        masks.push([...fields]);
      }
    }
    return provider.send(method, params);
  };
  const s = await make(plan([
    pred('if', 'SOL', '50', 'bid', 'ge'),
    pred('and', 'BTC', '45000', 'mark', 'le'),
    pred('and', 'ETH', '0.1', 'spread'),
    action('ETH', 25, limits),
  ]));
  const id = await register(s);
  const result = await discover(rpc, sequence.target, Number(await rpc('eth_blockNumber')));
  assert.equal(result.strategies.length, 1);
  const [found] = result.strategies;
  assert.equal(found.id, id);
  // Anvil snapshots and time jumps are independent of the host clock. Test
  // both sides of the freshness check using the local chain's clock.
  let now = (await time()) * 1000;
  t.mock.method(Date, 'now', () => now);
  // Misses of IF, regular AND and spread AND must all skip execute.
  const markets = marketBooks();
  markets[3].bid -= 1n;
  await set({ markets });
  now = (await time()) * 1000;
  assert.equal((await simulate(rpc, found, outsider.address)).status, 'waiting-if');
  assert.equal(simulations, 0);
  assert.deepEqual(masks, [[1n, 16n, 0n, 2n]]);
  markets[3].bid += 1n;
  markets[0].mark += 1n;
  await set({ markets });
  now = (await time()) * 1000;
  assert.equal((await simulate(rpc, found, outsider.address)).status, 'waiting-and');
  assert.equal(simulations, 0);
  markets[0].mark -= 1n;
  markets[1].ask = fixed('1502');
  await set({ markets });
  now = (await time()) * 1000;
  assert.equal((await simulate(rpc, found, outsider.address)).status, 'waiting-and');
  assert.equal(simulations, 0);
  assert.deepEqual(masks, Array(3).fill([1n, 16n, 0n, 2n]));
  await set();
  now = (await time()) * 1000;
  const check = await simulate(rpc, found, outsider.address);
  assert.equal(simulations, 1);
  assert.equal(check.status, 'simulated');
  assert.equal(check.intent, await sequence.connect(outsider).execute.staticCall(s, await expected(s)));
  assert.equal(await boundary.requests(), 0n);
  await send(sequence.connect(owner).setTrigger(id, partner.address));
  now = (await time()) * 1000;
  assert.equal((await simulate(rpc, found, outsider.address)).status, 'restricted');
  now += 6000;
  await assert.rejects(simulate(rpc, found, outsider.address), /block time/);
});

test('each THEN binds its own hedge and leverage, preserving spot targets at different margins', async () => {
  const actions = [
    { ...action('ETH', 25, limits), leverage: 5 },
    { ...action('SOL', 50, limits), leverage: 3 },
  ];
  const s = await make(plan([pred(), ...actions]));
  const reg = sequence.connect(owner).register.staticCall;
  const sig = await sign(s);
  await assert.rejects(reg(s, sig), /Blocked/);
  await send(boundary.setLeverage(hedges[0], 1, 5));
  // Even an approved leverage for the wrong asset in the second account cannot authorize SOL.
  await send(boundary.setLeverage(hedges[1], 1, 3));
  await assert.rejects(reg(s, sig), /Blocked/);
  await send(boundary.setLeverage(hedges[1], 3, 3));
  await set();
  const id = await register(s);
  for (const [i, b] of actions.entries()) {
    if (i) await wait(2);
    const q = quote(b, frame().markets[b.asset], '10');
    assert.equal(q.size, i ? '5' : '2.5');
    await set({ margin: fixed(q.margin) - 1n });
    await assert.rejects(sequence.execute.staticCall(s, await expected(s)), /Blocked/);
    await set({ margin: fixed(q.margin) });
    await send(sequence.execute(s, await expected(s)));
    assert.equal(await boundary.hedge(), hedges[i]);
    assert.equal(await boundary.leverage(), BigInt(b.leverage));
    assert.equal(await boundary.budgetUsd(), 0n);
    assert.equal(await boundary.size(), fixed(q.size));
    await terminal();
  }
  assert.equal((await sequence.progress(id)).state, 3n);
  await wait(2);
  await send(boundary.setLeverage(hedges[0], 1, 1));
  await set({ maxNotionalAtLeverage: 0 });
  await send(sequence.releaseClosed(id));
  assert.equal(await sequence.reserved(hedges[0]), ZeroHash);
});

test('market and account leverage are independently verified at registration and before every IOC', async () => {
  const a = { ...action('ETH', 25, limits), leverage: 5 };
  const s = await make(plan([pred(), a]));
  const reg = sequence.connect(owner).register.staticCall;
  for (const leverage of [0, 26]) {
    const invalid = structuredClone(s);
    invalid.stages[0].actions[0].leverage = leverage;
    await set({ leverage });
    await assert.rejects(reg(invalid, await sign(invalid)), /Blocked/);
  }
  await set({ leverage: 5 });
  await register(s);
  for (const maxLeverage of [0, 4]) {
    const markets = marketBooks();
    markets[1].maxLeverage = maxLeverage;
    await set({ markets, leverage: 5 });
    await assert.rejects(sequence.execute.staticCall(s, await expected(s)), /Blocked/);
  }
  for (const leverage of [1, 4, 6]) {
    await set({ leverage });
    await assert.rejects(sequence.execute.staticCall(s, await expected(s)), /Blocked/);
  }
  assert.equal(await boundary.requests(), 0n);
  assert.equal(await token.balanceOf(sequence.target), 0n);
  await set({ leverage: 5 });
  await send(sequence.execute(s, await expected(s)));
  assert.equal(await boundary.leverage(), 5n);
});

test('the signed margin-plus-royalty budget governs size, pre-funding, venue cap and settlement', async () => {
  const a = { ...action('ETH', 25, { ...limits, budgetUsd: '500' }), leverage: 5 };
  const q = quote(a, frame().markets.ETH, '10');
  assert.equal(q.size, '1.6625');
  const cap = fixed(q.orderCap);
  const [protocol, trigger] = await sequence.royaltyAmounts(cap);
  const reserve = protocol + trigger;
  const s = await make(plan([pred(), a]));
  const account = { leverage: 5, margin: fixed('500'), royaltyBudget: reserve };
  await set(account);
  await register(s);
  await set({ ...account, royaltyBudget: reserve - 1n });
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)), /InvalidRoyalty/);
  await set({ ...account, maxNotionalAtLeverage: fixed(q.exposure) - 1n });
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)), /Blocked/);
  assert.equal(await boundary.requests(), 0n);
  await set(account);
  await send(sequence.execute(s, await expected(s)));
  const intent = await boundary.last();
  assert.equal(await boundary.size(), fixed(q.size));
  assert.equal(await boundary.orderLimit(), cap);
  assert.equal(await boundary.leverage(), 5n);
  assert.equal(await boundary.budgetUsd(), fixed('500'));
  assert.equal((await sequence.receipts(intent)).maxUsd, cap);
  assert.equal(await sequence.reservedRoyalty(intent), reserve);
  assert.ok((cap + 4n) / 5n + reserve * 100n <= fixed('500'));
  await assert.rejects(boundary.deliver.staticCall(intent, fixed(q.size), cap + 1n), { data: sequence.interface.getError("Blocked").selector });
  await send(boundary.finalizeAndDeliver(intent, fixed(q.size), fixed(q.exposure)));
  assert.equal(await sequence.claimable(treasury.address), 872812n);
  assert.equal(await sequence.claimable(partner.address), 374062n);
  assert.equal(await sequence.availableRoyalty(), reserve - 872812n - 374062n);
});

test('venue tier caps apply even if the requested notional fits the signed maximum', async () => {
  const a = { ...action('ETH', 25, limits), leverage: 5 };
  const s = await make(plan([pred(), a]));
  await set({ leverage: 5, maxNotionalAtLeverage: fixed('3749.99') });
  await register(s);
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)), /Blocked/);
  await set({ leverage: 5, maxNotionalAtLeverage: fixed('3750') });
  await send(sequence.execute(s, await expected(s)));
  assert.equal(await boundary.orderLimit(), fixed('3750'));
  assert.equal(await sequence.reservedRoyalty(await boundary.last()), 1_875_000n);
  await assert.rejects(boundary.deliver.staticCall(await boundary.last(), fixed('2.5'), fixed('3750.01')), { data: sequence.interface.getError("Blocked").selector });
});

const boundedThen = (asset) => action(asset, 25, { ...limits, maxUsd: '4000' });

test('competing transactions in one block produce one request, reservation and reward', async () => {
  const s = await make(plan([pred(), boundedThen('ETH')]));
  const id = await register(s), intent = await expected(s);
  const txs = [];
  await provider.send('evm_setAutomine', [false]);
  try {
    for (const caller of [partner, outsider])
      txs.push(await sequence.connect(caller).execute(s, intent, { gasLimit: 1_500_000 }));
    await provider.send('evm_mine', []);
  } finally {
    await provider.send('evm_setAutomine', [true]);
  }
  const receipts = await Promise.all(txs.map((tx) => provider.getTransactionReceipt(tx.hash)));
  assert.equal(receipts[0].blockNumber, receipts[1].blockNumber);
  assert.deepEqual(receipts.map((r) => r.status).sort(), [0, 1]);
  const winner = receipts.find((r) => r.status === 1), loser = receipts.find((r) => r.status === 0);
  assert.equal(loser.logs.length, 0);
  assert.equal(await boundary.requests(), 1n);
  assert.equal(await sequence.pending(id), intent);
  assert.equal(await sequence.intentTrigger(intent), winner.from);
  const reserve = await sequence.reservedRoyalty(intent);
  const [protocol, reward] = await sequence.royaltyAmounts(await boundary.orderLimit());
  assert.equal(reserve, protocol + reward);
  assert.ok(reserve >= 1_875_000n && reserve <= 2_000_000n);
  assert.equal(await token.balanceOf(sequence.target), reserve);
  assert.equal((await sequence.queryFilter(sequence.filters.RoyaltyReserved(intent))).length, 1);
  await send(boundary.recordResult(intent, true, fixed('2.5'), fixed('3750')));
  await send(sequence.connect(outsider).reconcile(intent));
  await send(boundary.finalizeAndDeliver(intent, fixed('2.5'), fixed('3750')));
  await send(sequence.reconcile(intent));
  assert.equal((await sequence.queryFilter(sequence.filters.RevenueSplit(intent))).length, 1);
  assert.equal(await sequence.claimable(winner.from), 562_500n);
  assert.equal(await sequence.claimable(loser.from), 0n);
  assert.equal(await sequence.claimable(treasury.address), 1_312_500n);
  assert.equal(await sequence.pending(id), ZeroHash);
  assert.equal(await sequence.reservedRoyalty(intent), 0n);
});

test('the legacy one-argument execute selector cannot dispatch an otherwise eligible order', async () => {
  const { id: signatureHash } = await import('ethers');
  const s = await make(plan([pred(), boundedThen('ETH')]));
  await register(s);
  const strategy = sequence.interface.getFunction('execute').inputs[0];
  const selector = signatureHash(`execute(${strategy.format('sighash')})`).slice(0, 10);
  const data = selector + AbiCoder.defaultAbiCoder().encode([strategy], [s]).slice(2);
  assert.equal(sequence.interface.getFunction(selector), null);
  await assert.rejects(partner.call({ to: sequence.target, data }), { code: 'CALL_EXCEPTION' });
  await assert.rejects(sequence.execute.staticCall(s, ZeroHash), /UnexpectedIntent/);
  const intent = await expected(s);
  assert.equal(await sequence.execute.staticCall(s, intent), intent);
});

for (const newStage of [false, true]) {
  test(`frozen calldata cannot follow the cursor to ${newStage ? 'a new IF' : 'another THEN in the same stage'}`, async () => {
    const { keccak256 } = await import('ethers');
    const nextIf = newStage ? [pred('if', 'SOL', '50')] : [];
    const s = await make(plan([pred(), boundedThen('ETH'), ...nextIf, boundedThen('SOL')]));
    const id = await register(s);
    const intentAt = (stage, index) => keccak256(
      AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint8', 'uint8'], [id, stage, index]),
    );
    const first = intentAt(0, 0), next = newStage ? intentAt(1, 0) : intentAt(0, 1);
    const frozen = await sequence.connect(outsider).execute.populateTransaction(s, first);
    assert.equal(await outsider.call(frozen), first);
    await assert.rejects(sequence.execute.staticCall(s, next), /UnexpectedIntent/);
    await send(sequence.execute(s, first));
    await send(sequence.connect(owner).setTrigger(id, partner.address));
    await terminal();
    await wait(2);
    const markets = marketBooks();
    markets[newStage ? 3 : 0].mark = fixed(newStage ? '51' : '50001');
    await set({ markets });
    assert.equal(await expected(s), next);
    await assert.rejects(outsider.call(frozen), { data: sequence.interface.getError('UnauthorizedTrigger').selector });
    await assert.rejects(sequence.connect(outsider).execute.staticCall(s, next), /UnauthorizedTrigger/);
    await send(sequence.connect(owner).setTrigger(id, ZeroAddress));
    await assert.rejects(sequence.connect(outsider).execute.staticCall(s, next), /Blocked/);
    await set();
    await assert.rejects(outsider.call(frozen), { data: sequence.interface.getError('UnexpectedIntent').selector });
    assert.equal(await boundary.requests(), 1n);
    assert.equal(await sequence.pending(id), ZeroHash);
    assert.equal(await sequence.intentTrigger(next), ZeroAddress);
    await send(sequence.connect(outsider).execute(s, next));
    assert.equal(await boundary.requests(), 2n);
    assert.equal(await boundary.asset(), 3n);
    assert.equal(await sequence.pending(id), next);
    assert.equal(await sequence.intentTrigger(first), partner.address);
    assert.equal(await sequence.intentTrigger(next), outsider.address);
  });
}

test('release requires the current reader sequence even for a recent post-fill account proof', async () => {
  const s = await make(plan([pred(), boundedThen('ETH')]));
  const id = await register(s);
  await send(sequence.execute(s, await expected(s)));
  await terminal();
  const progress = await sequence.progress(id);
  await wait(3);
  const cached = progress.sequence + 1n, current = cached + 1n;
  const observed = (await time()) - 1;
  assert.ok(BigInt(observed) > progress.lastFill);
  await set({ observed, sequence: cached, marketOverrides: { sequence: current } });
  await assert.rejects(sequence.releaseClosed.staticCall(id), /Blocked/);
  assert.equal(await sequence.reserved(source), id);
  assert.equal(await sequence.reserved(hedges[0]), id);
  await set({ observed, sequence: current, marketOverrides: { sequence: current } });
  await send(sequence.releaseClosed(id));
  assert.equal(await sequence.reserved(source), ZeroHash);
  assert.equal(await sequence.reserved(hedges[0]), ZeroHash);
});

test('adapter order IDs cannot collide, and missing acknowledgement rolls back every write', async () => {
  const s = await make(plan([pred(), action('ETH', 25, limits)]));
  const id = await register(s), intent = await expected(s);
  const clientId = BigInt.asUintN(128, BigInt(intent));
  await assert.rejects(boundary.connect(outsider).requestIocSell.staticCall(
    intent, hedges[0], 1, fixed('2.5'), fixed('1492.5'), fixed('3750'), s.expiry, 1, 0, ZeroHash,
  ), /InvalidSubmission/);
  await send(boundary.setCollision(clientId, id));
  await assert.rejects(sequence.execute.staticCall(s, intent), /Blocked/);
  await send(boundary.setCollision(clientId, ZeroHash));
  await send(boundary.setSkipRecording(true));
  await set();
  await assert.rejects(send(sequence.execute(s, intent, { gasLimit: 1_500_000 })));
  assert.equal(await boundary.requests(), 0n);
  assert.equal(await sequence.intentTrigger(intent), ZeroAddress);
  assert.equal(await sequence.pending(id), ZeroHash);
  assert.equal((await sequence.receipts(intent)).size, 0n);
  assert.equal(await token.balanceOf(sequence.target), 0n);
  await send(boundary.setSkipRecording(false));
  await set();
  await send(sequence.connect(outsider).execute(s, intent));
  assert.equal(await boundary.submittedIntent(clientId), intent);
  assert.equal(await sequence.intentTrigger(intent), outsider.address);
  await terminal();
  assert.equal(await boundary.submittedIntent(clientId), intent);
});

test('minimum order applies at registration and to rounded IOC size times limit before reservation', async () => {
  const s = await make(plan([pred(), action('ETH', 25, { ...limits, maxSize: '0.1' })]));
  for (const bad of [{ maxUsd: fixed('9.99999999') }, { budgetUsd: fixed('10.00499999') }]) {
    const invalid = structuredClone(s);
    Object.assign(invalid.stages[0].actions[0], bad);
    await assert.rejects(sequence.connect(owner).register.staticCall(invalid, await sign(invalid)), /Blocked/);
  }
  await register(s);
  const intent = await expected(s);
  const markets = marketBooks();
  markets[1].mark = fixed('101');
  markets[1].bid = fixed('100.49');
  await set({ markets });
  await assert.rejects(sequence.execute.staticCall(s, intent), /Blocked/);
  assert.equal(await boundary.requests(), 0n);
  assert.equal(await token.balanceOf(sequence.target), 0n);
  markets[1].bid = fixed('100.50');
  await set({ markets });
  await send(sequence.execute(s, intent));
  assert.equal(await boundary.size(), fixed('0.1'));
  assert.equal(await boundary.price(), fixed('100'));
});

test('a small budget that rounds down below the venue minimum never dispatches', async () => {
  const a = { ...action('ETH', 25, { ...limits, budgetUsd: '2.005' }), leverage: 5 };
  await set({ leverage: 5 });
  const s = await make(plan([pred(), a]));
  await register(s);
  await assert.rejects(sequence.execute.staticCall(s, await expected(s)), /Blocked/);
  assert.equal(await boundary.requests(), 0n);
});

test('an enforceable price ceiling and collateral reduce the reserve without oversizing or resizing', async () => {
  const s = await make(plan([pred(), { ...action('ETH', 25, limits), leverage: 5 }]));
  await set({ leverage: 5 });
  await register(s);
  const intent = await expected(s);
  for (const maxFillPrice of [0n, fixed('1499.99')]) {
    await set({ leverage: 5, maxFillPrice });
    await assert.rejects(sequence.execute.staticCall(s, intent), /Blocked/);
  }
  await set({ leverage: 5, margin: fixed('750'), maxFillPrice: fixed('1520'), royaltyBudget: 1_875_000n });
  await send(sequence.execute(s, intent));
  assert.equal(await boundary.orderLimit(), fixed('3750'));
  assert.equal(await boundary.size(), fixed('2.5'));
  assert.equal(await sequence.reservedRoyalty(intent), 1_875_000n);
  assert.equal((await sequence.receipts(intent)).maxUsd, fixed('3750'));
});

test('an improved price within the firm quote settles normally and releases only unused reserves', async () => {
  const s = await make();
  const id = await register(s), intent = await expected(s);
  await set({ maxFillPrice: fixed('1502') });
  await send(sequence.execute(s, intent));
  assert.equal(await boundary.orderLimit(), fixed('3755'));
  assert.equal(await sequence.reservedRoyalty(intent), 1_877_500n);
  await send(boundary.finalizeAndDeliver(intent, fixed('2.5'), fixed('3752.5')));
  assert.equal(await sequence.availableRoyalty(), 1250n);
  assert.equal((await sequence.progress(id)).state, 1n);
  assert.deepEqual([...(await sequence.royaltyShortfall(intent))], [0n, 0n]);
});

for (const viaCallback of [false, true]) {
  test(`verified over-limit fill via ${viaCallback ? 'callback' : 'recovery'} records exposure once and stops`, async () => {
    const p = plan([pred(), action('ETH', 25, { ...limits, maxUsd: '3750.001' }), action('SOL', 25, limits)]);
    const s = await make(p), id = await register(s), intent = await expected(s);
    await send(sequence.execute(s, intent));
    const cap = fixed('3750.001'), actual = fixed('2.5'), value = fixed('3752.5');
    const [prot, reward] = await sequence.royaltyAmounts(cap);
    const [fullProt, fullReward] = await sequence.royaltyAmounts(value);
    await send(boundary.recordResult(intent, false, actual, value));
    await assert.rejects(boundary.deliver.staticCall(intent, actual, value));
    await assert.rejects(sequence.reconcile.staticCall(intent));
    await send(boundary.recordResult(ZeroHash, true, actual, value));
    await assert.rejects(boundary.deliver.staticCall(intent, actual, value));
    await send(boundary.recordResult(intent, true, actual, value));
    await assert.rejects(boundary.deliver.staticCall(intent, actual, value + 1n));
    await send(token.configureTransfers(true, false));
    if (viaCallback) await send(boundary.deliver(intent, actual, value));
    else {
      await wait(3601);
      await send(sequence.connect(outsider).reconcile(intent));
    }
    const r = await sequence.receipts(intent);
    assert.equal(r.actual, actual);
    assert.equal(r.notionalUsd, value);
    assert.equal(r.settled, true);
    assert.equal((await sequence.progress(id)).state, 8n);
    assert.equal(await sequence.pending(id), ZeroHash);
    assert.equal(await sequence.filled(id, 1), actual);
    assert.equal(await sequence.reserved(source), id);
    assert.equal(await sequence.reservedRoyalty(intent), 0n);
    assert.equal(await sequence.claimable(partner.address), reward);
    assert.equal(await sequence.claimable(treasury.address), prot);
    assert.equal(await sequence.availableRoyalty(), 0n);
    const due = [fullProt - prot, fullReward - reward];
    assert.deepEqual([...(await sequence.royaltyShortfall(intent))], due);
    assert.notDeepEqual(due, [...(await sequence.royaltyAmounts(value - cap))]);
    await send(sequence.reconcile(intent));
    await send(boundary.deliver(intent, actual, value));
    await assert.rejects(boundary.deliver.staticCall(intent, actual, cap));
    await assert.rejects(sequence.execute.staticCall(s, await sequence.orderIntent(id, 0, 1)), /Blocked/);
    assert.equal(await boundary.requests(), 1n);
    assert.equal((await sequence.queryFilter(sequence.filters.LimitExceeded(id, intent))).length, 1);
    assert.equal((await sequence.queryFilter(sequence.filters.RevenueSplit(intent))).length, 1);
    await assert.rejects(sequence.connect(owner).coverRoyaltyShortfall.staticCall(intent));
    await assert.rejects(send(boundary.cover(intent, { gasLimit: 300000 })));
    await send(token.configureTransfers(false, true));
    await assert.rejects(send(boundary.cover(intent, { gasLimit: 300000 })));
    assert.deepEqual([...(await sequence.royaltyShortfall(intent))], due);
    assert.equal(await token.balanceOf(sequence.target), prot + reward);
    await wait(2);
    await set({ isolatedAndEmpty: false });
    await assert.rejects(sequence.releaseClosed.staticCall(id), /Blocked/);
    await set({ restrictedSignerApproved: false });
    await send(sequence.releaseClosed(id));
    assert.equal(await sequence.reserved(source), ZeroHash);
    await send(token.configureTransfers(false, false));
    await send(boundary.cover(intent));
    await assert.rejects(boundary.cover.staticCall(intent));
    assert.deepEqual([...(await sequence.royaltyShortfall(intent))], [0n, 0n]);
    assert.equal(await sequence.claimable(treasury.address), fullProt);
    assert.equal(await sequence.claimable(partner.address), fullReward);
    assert.equal(await token.balanceOf(sequence.target), fullProt + fullReward);
    await send(sequence.claimRoyalty());
    await send(sequence.connect(treasury).claimRoyalty());
    assert.equal(await token.balanceOf(sequence.target), 0n);
  });
}

// Exercise the real policy against a 31337-only implementation of eavefi's
// Kinetiq hooks. No provider address, API, or account key is used.
async function kinetiqRoute() {
  const signer = await deploy('MockKinetiq');
  const grant = {
    registrar: '0x' + 'ab'.repeat(32),
    approvalId: '0x' + 'cd'.repeat(32),
    agent: outsider.address,
    validUntil: (await time()) + 7200,
  };
  const request = '0x' + '01'.repeat(32);
  const configure = (edit = {}, next = request) => send(signer.configure({ ...grant, ...edit }, next));
  await configure();
  const target = getCreateAddress({ from: deployer.address, nonce: (await deployer.getNonce()) + 2 });
  const adapter = await deploy('KinetiqFixture', target, signer.target, grant.registrar);
  const usd = await deploy('QuoteToken', adapter.target, 6);
  const q = (await deploy('EavefiSequence', boundary.target, adapter.target, treasury.address, usd.target)).connect(partner);
  assert.equal(q.target, target);
  await send(adapter.approveFees());
  await set();
  const s = await make();
  const id = await q.digest(s);
  const intent = await q.orderIntent(id, 0, 0);
  const signature = await owner.signTypedData({ ...domain, verifyingContract: target }, types, s);
  const enroll = () => send(q.connect(owner).register(s, signature));
  const execute = () => send(q.execute(s, intent));
  return { q, adapter, signer, grant, request, configure, enroll, execute, s, id, intent, usd };
}

test('Kinetiq requires a live approved registrar and pins the exact account grant until release', async () => {
  const { q, adapter, configure, enroll, execute, id, s, intent, signer } = await kinetiqRoute();
  for (const invalid of [
    { registrar: ZeroHash }, { agent: ZeroAddress }, { validUntil: await time() }, { approvalId: ZeroHash },
  ]) {
    await configure(invalid);
    await assert.rejects(enroll);
  }
  await configure();
  await enroll();
  const pinned = await q.registeredBinding(hedges[0]);
  assert.notEqual(pinned, ZeroHash);
  for (const change of [
    { registrar: ZeroHash }, { agent: owner.address }, { approvalId: '0x' + '42'.repeat(32) },
  ]) {
    await configure(change);
    await assert.rejects(q.execute.staticCall(s, intent));
  }
  await configure();
  await set({ restrictedSignerApproved: false });
  await assert.rejects(execute);
  assert.equal(await signer.requests(), 0n);
  assert.equal(await adapter.booked(hedges[0]), 0n);
  await send(q.connect(owner).cancel(id));
  assert.equal(await q.registeredBinding(hedges[0]), ZeroHash);
});

test('Kinetiq dispatch is atomic with fees, and only the pinned sequence can submit the order', async () => {
  const { q, adapter, signer, grant, request, configure, enroll, execute, s, id, intent, usd } = await kinetiqRoute();
  await enroll();
  await assert.rejects(adapter.requestIocSell.staticCall(
    intent, hedges[0], 1, fixed('2.5'), fixed('1500'), fixed('3750'), s.expiry, 1, 0, ZeroHash,
  ));
  const funds = await usd.balanceOf(adapter.target);
  await configure({}, ZeroHash);
  await assert.rejects(execute);
  assert.equal(await signer.requests(), 0n);
  assert.equal(await usd.balanceOf(adapter.target), funds);
  assert.equal(await q.reservedRoyalty(intent), 0n);
  assert.equal(await q.pending(id), ZeroHash);
  await configure();
  await execute();
  const o = await signer.lastOrder(), ticket = await adapter.submissions(intent);
  assert.equal(ticket.requestId, request);
  assert.equal(await adapter.requestIntent(request), intent);
  assert.equal(ticket.commitment, await signer.lastCommitment());
  assert.equal(o.intent, intent);
  assert.equal(o.strategy, id);
  assert.equal(o.owner, owner.address);
  assert.equal(o.binding, await q.registeredBinding(hedges[0]));
  assert.equal(o.agent, grant.agent);
  assert.equal(o.approvalId, grant.approvalId);
  assert.equal(o.hedge, hedges[0]);
  assert.equal(o.source, source);
  assert.equal(o.coreBlock, (await q.progress(id)).sequence);
  assert.equal(o.asset, 1n);
  assert.equal(o.size, fixed('2.5'));
  assert.equal(o.maxUsd, (await q.receipts(intent)).maxUsd);
  assert.equal(o.expiry, BigInt(s.expiry));
  assert.equal(o.royalty, await q.reservedRoyalty(intent));
  assert.equal(await adapter.booked(o.hedge), o.royalty);
  assert.equal(await q.intentTrigger(intent), partner.address);
  assert.equal(await q.claimable(partner.address), 0n);
  await assert.rejects(q.execute.staticCall(s, intent));
  assert.equal(await signer.requests(), 1n);
});

test('Kinetiq rejects changed collateral between fee reservation and order submission', async () => {
  const { q, adapter, signer, enroll, execute, id, intent, usd } = await kinetiqRoute();
  await enroll();
  await send(adapter.changeMargin(true));
  await assert.rejects(execute, { data: adapter.interface.getError('InvalidSubmission').selector });
  assert.equal(await signer.requests(), 0n);
  assert.equal(await usd.balanceOf(q.target), 0n);
  assert.equal(await q.pending(id), ZeroHash);
  assert.equal(await q.reservedRoyalty(intent), 0n);
  await send(adapter.changeMargin(false));
  await execute();
  assert.equal(await signer.requests(), 1n);
});

test('Kinetiq limits queued work to the earlier of the grant and strategy expiry', async () => {
  const { signer, configure, enroll, execute } = await kinetiqRoute();
  const validUntil = (await time()) + 60;
  await configure({ validUntil });
  await enroll();
  await execute();
  assert.equal((await signer.lastOrder()).expiry, BigInt(validUntil));
});

test('Kinetiq callbacks are notifications only and cannot apply an unrelated or provisional receipt', async () => {
  const { q, adapter, signer, request, enroll, execute, id, intent, s } = await kinetiqRoute();
  await enroll();
  await execute();
  const commitment = await signer.lastCommitment();
  const final = { requestId: request, commitment, finalized: true, filledSize: fixed('2.5'), filledUsd: fixed('3750') };
  await assert.rejects(adapter.notify.staticCall(request));
  await assert.rejects(signer.notify.staticCall(adapter.target, ZeroHash));
  await assert.rejects(q.reconcile.staticCall(intent));
  for (const bad of [{ requestId: ZeroHash }, { commitment: ZeroHash }, { finalized: false }]) {
    await send(signer.record(request, { ...final, ...bad }));
    await assert.rejects(signer.notify.staticCall(adapter.target, request));
    await assert.rejects(q.reconcile.staticCall(intent));
    assert.equal(await q.pending(id), intent);
    assert.equal(await q.claimable(partner.address), 0n);
  }
  await send(signer.record(request, final));
  await send(signer.notify(adapter.target, request));
  await send(signer.notify(adapter.target, request));
  await send(q.reconcile(intent));
  assert.equal(await q.claimable(partner.address), 562500n);
  assert.equal(await q.claimable(treasury.address), 1312500n);
  assert.equal((await q.queryFilter(q.filters.Settled(intent))).length, 1);
  await wait(2);
  await set();
  // The mock writer incorrectly acknowledges THEN #2 with the same ID as THEN #1.
  const next = await q.orderIntent(id, 0, 1);
  await assert.rejects(q.execute.staticCall(s, next), { data: adapter.interface.getError('InvalidSubmission').selector });
  assert.equal(await adapter.requestIntent(request), intent);
});

test('Kinetiq recovery uses the original record after revocation and expiry, without another order', async () => {
  const { q, signer, request, configure, enroll, execute, id, intent } = await kinetiqRoute();
  await enroll();
  await execute();
  await configure({ agent: ZeroAddress });
  await wait(3601);
  await assert.rejects(q.reconcile.staticCall(intent));
  assert.equal(await q.pending(id), intent);
  await send(signer.record(request, [request, await signer.lastCommitment(), true, fixed('1'), fixed('1500')]));
  await send(q.connect(outsider).reconcile(intent));
  assert.equal((await q.progress(id)).state, 4n);
  assert.equal(await q.claimable(partner.address), 225000n);
  assert.equal(await signer.requests(), 1n);
  await assert.rejects(q.releaseClosed.staticCall(id));
  await wait(2);
  await set({ restrictedSignerApproved: false, ownedAndLinked: false });
  await send(q.releaseClosed(id));
  assert.equal(await q.registeredBinding(hedges[0]), ZeroHash);
});

test('only a true IF with every AND satisfied executes across all one-to-four condition inputs', async () => {
  const predicates = [
    pred('if', 'BTC', '45000', 'mark', 'le'),
    pred('and', 'ETH', '1500', 'bid', 'ge'),
    pred('and', 'HYPE', '0', 'funding', 'ge'),
    pred('and', 'SOL', '0.02', 'funding', 'le'),
  ];
  for (let length = 1; length <= predicates.length; ++length) {
    const terms = predicates.slice(0, length);
    const s = await make(plan([...terms, action('SOL', 25, limits)]));
    for (let mask = 0; mask < 2 ** terms.length; mask++) {
      // Give each assignment the same unused nonce and empty order history.
      const snapshot = await provider.send('evm_snapshot', []);
      const inputs = terms.map((_, i) => Boolean(mask & (1 << i)));
      const label = 'inputs ' + inputs.join(',');
      const markets = marketBooks();
      terms.forEach(({ asset, field, value, op }, i) => {
        // A true input sits exactly on the inclusive threshold. A false one misses by 1e-8.
        markets[c.symbols.indexOf(asset)][field] = fixed(value) + (inputs[i] ? 0n : op === 'le' ? 1n : -1n);
      });
      await set({ markets });
      const id = await register(s), intent = await expected(s);
      if (inputs.every(Boolean)) {
        await send(sequence.execute(s, intent));
        assert.equal(await boundary.requests(), 1n, label);
        assert.equal(await boundary.last(), intent, label);
        assert.equal(await sequence.pending(id), intent, label);
      } else {
        await assert.rejects(sequence.execute.staticCall(s, intent), /Blocked/, label);
        await assert.rejects(send(sequence.execute(s, intent, { gasLimit: 1_500_000 })), { code: 'CALL_EXCEPTION' }, label);
        assert.equal(await boundary.requests(), 0n, label);
        assert.equal(await sequence.pending(id), ZeroHash, label);
        assert.equal((await sequence.progress(id)).state, 1n, label);
      }
      assert.equal(await provider.send('evm_revert', [snapshot]), true);
    }
  }
});

test('IF and all AND checks remain mandatory across 5–12 conditions', async () => {
  const fields = ['mark', 'bid', 'funding'];
  const prices = frame().markets;
  for (let n = 5; n <= 12; n++) {
    const terms = Array.from({ length: n }, (_, i) => {
      const asset = c.symbols[i % 4], field = fields[Math.floor(i / 4)];
      return pred(!i ? 'if' : 'and', asset, prices[asset][field], field, 'ge');
    });
    const s = await make(plan([...terms, action('SOL', 25, limits)]));
    for (const [misses, allowed] of [
      [[], true], [[0], false], [[1], false], [[n - 2], false], [[n - 1], false],
    ]) {
      const snapshot = await provider.send('evm_snapshot', []);
      const markets = marketBooks();
      for (const i of misses) markets[i % 4][terms[i].field] -= 1n;
      await set({ markets });
      const id = await register(s), intent = await expected(s);
      if (allowed) {
        await send(sequence.execute(s, intent));
        assert.equal(await sequence.pending(id), intent);
      } else {
        await assert.rejects(sequence.execute.staticCall(s, intent), /Blocked/);
        assert.equal(await sequence.pending(id), ZeroHash);
      }
      assert.equal(await boundary.requests(), allowed ? 1n : 0n);
      assert.equal(await provider.send('evm_revert', [snapshot]), true);
    }
  }
});
