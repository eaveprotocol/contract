// Only HyperCore endpoints and test USDC are fixtures. The engine, reader,
// factory, per-order wallets and royalty transfers all execute on local Anvil.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { AbiCoder, Contract, ContractFactory, JsonRpcProvider, ZeroAddress, ZeroHash, concat, toBeHex } from 'ethers';
import { compileHedge } from '../scripts/compile.mjs';
import { types } from '../lib/policy.mjs';
import { ABI, createFactoryTrigger, discover, simulate } from './vendor/eavefi-trigger.mjs';

const writer = '0x3333333333333333333333333333333333333333';
const usdc = '0x2B3370eE501B4a559b57D449569354196457D8Ab';
const send = async tx => (await tx).wait();
const rejected = promise => assert.rejects(promise, { code: 'CALL_EXCEPTION' });
const unit = 100_000_000n;
let anvil, rpc, base, artifacts, admin, owner, bot, other, treasury, mock, token, engine, factory, wallet, policy, id, intent;
const read = (method, params = []) => rpc.send(method, params);
const now = async () => Number((await read('eth_getBlockByNumber', ['latest', false])).timestamp);

before(async () => {
  artifacts = compileHedge(true);
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const bin = 'node_modules/@foundry-rs/anvil-' + process.platform + '-' + arch +
    '/bin/anvil' + (process.platform === 'win32' ? '.exe' : '');
  anvil = spawn(bin, [
    '--host', '127.0.0.1', '--port', String(port), '--chain-id', '998', '--hardfork', 'cancun',
    '--mnemonic-random', '12', '--silent',
  ], { stdio: ['ignore', 'ignore', 'inherit'] });
  const url = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 150; i++) {
    try {
      await fetch(url);
      break;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }
  rpc = new JsonRpcProvider(url, 998, { staticNetwork: true, pollingInterval: 10, cacheTimeout: -1, batchMaxCount: 1 });
  assert.equal(await rpc.send('eth_chainId', []), '0x3e6');
  [admin, owner, bot, other, treasury] = await rpc.listAccounts();
  for (const address of [writer, 0x800, 0x801, 0x803, 0x806, 0x809, 0x80a, 0x80c, 0x80e, 0x810])
    await read('anvil_setCode', [toBeHex(address, 20), artifacts.CoreHedgeFixture.runtime]);
  await read('anvil_setCode', [usdc, artifacts.HedgeDollarFixture.runtime]);
  token = new Contract(usdc, artifacts.HedgeDollarFixture.abi, owner);
  mock = new Contract(writer, artifacts.CoreHedgeFixture.abi, admin);
  await send(mock.next());
  await send(mock.margin(10, true));
  await send(mock.book(500_000, 500_100));
  await read('anvil_setCode', ['0x958013415f2f9b53a7794D1be25693978287d26e', artifacts.HyperEVMRead.runtime]);
  const h = artifacts.EavefiCoreHedgeV1;
  engine = (await (await new ContractFactory(h.abi, h.bytecode, admin).deploy(treasury.address)).waitForDeployment()).connect(owner);
  factory = new Contract(await engine.boundary(), artifacts.EavefiHedgeFactoryV1.abi, owner);
  assert.equal(await factory.sequence(), engine.target);
  wallet = await create();
  await send(token.mint(owner.address, 1_000_000));
  await send(token.approve(engine.target, 50_000));
  base = await read('evm_snapshot');
});
after(() => { rpc?.destroy(); anvil?.kill(); });

async function create() {
  const tx = await send(factory.createHedgeWallet(50_000));
  const event = tx.logs.find(l => l.fragment?.name === 'HedgeWalletCreated');
  assert.equal(event.args.owner, owner.address);
  const wallet = new Contract(event.args.wallet, artifacts.EavefiHedgeWalletV1.abi, owner);
  assert.equal(await wallet.owner(), owner.address);
  await send(mock.seed(wallet.target, 12_000_000));
  return wallet;
}

beforeEach(async () => {
  assert.ok(await read('evm_revert', [base]));
  base = await read('evm_snapshot');
  // Reverting restores an old block and can retain an earlier test's time offset.
  // Mine a fresh local head before exercising clients that check wall-clock age.
  const wall = Math.floor(Date.now() / 1000);
  if (wall > await now()) {
    await read('evm_setNextBlockTimestamp', [wall]);
    await read('evm_mine');
  }
  policy = {
    owner: owner.address, source: owner.address, expiry: await now() + 3600, nonce: 123,
    initialTrigger: ZeroAddress, stages: [{
      conditions: [
        { join: 0, asset: 2, field: 0, above: true, value: 50n * unit },
        { join: 1, asset: 2, field: 3, above: false, value: 10_000_000 },
      ],
      actions: [{
        asset: 2, ratio: 25, maxSize: unit, maxUsd: 60n * unit, floor: 48n * unit, slippageBps: 50,
        hedge: wallet.target, leverage: 10, budgetUsd: 7n * unit,
      }],
    }],
  };
});

async function sign(strategy, signer = owner) {
  const domain = { name: 'Eave Sequence', version: '3', chainId: 998, verifyingContract: engine.target };
  return signer.signTypedData(domain, types, strategy);
}

async function register() {
  id = await engine.digest(policy);
  intent = await engine.orderIntent(id, 0, 0);
  return send(engine.register(policy, await sign(policy)));
}
const execute = () => send(engine.connect(bot).execute(policy, intent));
const simulateBot = () => engine.connect(bot).execute.staticCall(policy, intent);
const ioc = (close, limit, size, client) => concat(['0x01000001', AbiCoder.defaultAbiCoder().encode(
  ['uint32', 'bool', 'uint64', 'uint64', 'bool', 'uint8', 'uint128'], [135, close, limit, size, close, 3, client],
)]);
const raw = tx => mock.interface.parseLog(tx.logs.find(l => l.address === writer)).args;

test('V1 Core | discover → simulate → wallet IOC → later full position → split USDC and claim exact surplus', async () => {
  const registration = await register();
  const { strategies } = await discover(read, await factory.sequence(), registration.blockNumber);
  assert.equal(strategies.length, 1);
  assert.equal((await simulate(read, strategies[0], bot.address)).intent, intent);
  assert.equal(await mock.requests(), 0n);
  const tx = await execute();
  const client = BigInt.asUintN(128, BigInt(intent));
  assert.deepEqual([...raw(tx)], [wallet.target, ioc(false, 4_975_000_000n, unit, client)]);
  assert.equal(await factory.submittedIntent(client), intent);
  assert.equal(await wallet.openedIntent(), intent);
  assert.equal(await engine.royaltyPayer(intent), owner.address);
  assert.equal(await engine.reservedRoyalty(intent), 30_000n);
  assert.equal(await token.balanceOf(engine.target), 30_000n);
  assert.equal(await engine.claimable(treasury.address), 0n);
  await rejected(simulateBot());
  await rejected(engine.reconcile.staticCall(intent));
  await send(mock.position(wallet.target, -100, 50_000_000));
  await rejected(engine.reconcile.staticCall(intent));
  await send(mock.next());
  await send(engine.connect(other).reconcile(intent));
  await send(engine.reconcile(intent));
  assert.equal((await engine.receipts(intent)).notionalUsd, 50n * unit);
  assert.equal((await engine.progress(id)).state, 3n);
  assert.equal(await engine.availableRoyalty(), 0n);
  await rejected(engine.connect(other).claimRoyalty.staticCall());
  for (const [user, share] of [[treasury, 17_500n], [bot, 7_500n], [owner, 5_000n]]) {
    const previous = await token.balanceOf(user.address);
    assert.equal(await engine.claimable(user.address), share);
    await send(engine.connect(user).claimRoyalty());
    assert.equal(await token.balanceOf(user.address), previous + share);
    await rejected(engine.connect(user).claimRoyalty.staticCall());
  }
  assert.equal(await token.balanceOf(engine.target), 0n);
  assert.equal(await mock.requests(), 1n);
});

test('V1 Core | direct owner, isolated leverage, enough collateral and no pending withdrawal required', async () => {
  await rejected(wallet.connect(bot).openShort.staticCall(toBeHex(1,32), unit, 50n * unit));
  await rejected(wallet.connect(other).withdrawUSDC.staticCall(false, 1, 1));
  for (const source of [other.address, wallet.target]) {
    policy.source = source;
    await rejected(register());
  }
  policy.source = owner.address;
  await send(mock.margin(10, false));
  await rejected(register());
  await send(mock.margin(5, true));
  await rejected(register());
  await send(mock.margin(10, true));
  await register();
  await send(mock.seed(wallet.target, 4_999_999));
  await rejected(simulateBot());
  await send(mock.seed(wallet.target, 12_000_000));
  await send(wallet.withdrawUSDC(false, 1, 1));
  await rejected(simulateBot());
  assert.equal(await token.balanceOf(engine.target), 0n);
});

test('V1 Core | trigger rotation, false AND, no allowance and failed Writer leave no paid or pending order', async () => {
  policy.initialTrigger = other.address;
  await register();
  await rejected(simulateBot());
  await send(engine.setTrigger(id, bot.address));
  await send(mock.book(500_000, 502_000));
  await rejected(simulateBot());
  await send(mock.book(500_000, 500_100));
  await send(token.approve(engine.target, 29_999));
  await rejected(simulateBot());
  await send(token.approve(engine.target, 30_000));
  await send(mock.pause(true));
  await rejected(send(engine.connect(bot).execute(policy, intent, { gasLimit: 2_000_000 })));
  assert.equal(await token.balanceOf(engine.target), 0n);
  assert.equal(await wallet.openedIntent(), ZeroHash);
  assert.equal(await engine.pending(id), ZeroHash);
  assert.equal(await engine.intentTrigger(intent), ZeroAddress);
  await send(mock.pause(false));
  await execute();
  assert.equal(await engine.intentTrigger(intent), bot.address);
});

test('V1 Core | partial, flat, long, price mismatch or excess cannot establish full fill or trigger retries', async () => {
  await register();
  await execute();
  await send(mock.next());
  for (const [lots, entry] of [[0,0], [-99,49_500_000], [100,50_000_000], [-101,50_500_000], [-100,49_000_000]]) {
    await send(mock.position(wallet.target, lots, entry));
    await rejected(engine.reconcile.staticCall(intent));
  }
  assert.equal(await engine.pending(id), intent);
  assert.equal(await engine.reservedRoyalty(intent), 30_000n);
  await rejected(simulateBot());
  assert.equal(await mock.requests(), 1n);
});

test('V1 Core | shortfall halts progression without extra owner debit, sponsorship covers both once', async () => {
  await register();
  await execute();
  await send(mock.next());
  await send(mock.position(wallet.target, -100, 61_000_000));
  await send(engine.reconcile(intent));
  assert.equal((await engine.progress(id)).state, 8n);
  assert.equal(await token.balanceOf(owner.address), 970_000n);
  assert.deepEqual([...(await engine.royaltyShortfall(intent))], [350n, 150n]);
  await send(token.mint(other.address, 500));
  await send(token.connect(other).approve(factory.target, 500));
  await send(factory.connect(other).sponsorShortfall(intent));
  assert.equal(await engine.claimable(treasury.address), 21_350n);
  assert.equal(await engine.claimable(bot.address), 9_150n);
  await rejected(factory.sponsorShortfall.staticCall(intent));
});

test('V1 Core | only owner may reduce, never reverse, even for an ambiguous partial position', async () => {
  await register();
  await execute();
  await send(mock.next());
  await send(mock.position(wallet.target, -25, 12_500_000));
  const args = [unit, 51n * unit, 0, await now() + 600];
  await rejected(wallet.connect(other).closeShort.staticCall(...args));
  await rejected(wallet.closeShort.staticCall(unit, 51n * unit, 0, await now()));
  const tx = await send(wallet.closeShort(...args));
  assert.deepEqual([...raw(tx)], [wallet.target, ioc(true, 51n * unit, unit / 4n, 0)]);
  await rejected(wallet.closeShort.staticCall(...args));
  assert.equal(await engine.pending(id), intent);
});

test('V1 Core | two THENs bind two different wallets, separate reservations and winning callers', async () => {
  const second = await create();
  const actions = policy.stages[0].actions;
  actions.push({ ...actions[0], hedge: second.target });
  await send(token.approve(engine.target, 60_000));
  await register();
  await execute();
  await send(mock.position(wallet.target, -100, 50_000_000));
  await send(mock.next());
  await send(engine.reconcile(intent));
  const next = await engine.orderIntent(id, 0, 1);
  await rejected(simulateBot());
  await rejected(engine.connect(other).execute.staticCall(policy, next));
  await read('evm_increaseTime', [2]);
  await send(mock.next());
  const tx = await send(engine.connect(other).execute(policy, next));
  assert.equal(raw(tx)[0], second.target);
  assert.equal(await engine.intentTrigger(next), other.address);
  assert.equal(await engine.intentTrigger(intent), bot.address);
  assert.equal(await engine.reservedRoyalty(next), 30_000n);
  assert.equal(await engine.claimable(owner.address), 5_000n);
  assert.equal(await token.balanceOf(engine.target), 60_000n);
});

test('V1 Core | preserve verified full entry across an owner close, release only after flat and never reopen the wallet', async () => {
  await register();
  await execute();
  await send(mock.next());
  await send(mock.position(wallet.target, -100, 50_000_000));
  await send(wallet.closeShort(unit, 51n * unit, 0, await now() + 600));
  await send(mock.position(wallet.target, 0, 0));
  await send(mock.next());
  await send(engine.reconcile(intent));
  assert.equal(await engine.claimable(bot.address), 7_500n);
  await read('evm_increaseTime', [2]);
  await send(mock.next());
  await send(engine.releaseClosed(id));
  assert.equal(await engine.reserved(owner.address), ZeroHash);
  policy.nonce++;
  await rejected(register());
});

test('V1 Core | update atomically replaces all conditions and invalidates cached calls', async () => {
  const start = await register();
  const old = (await discover(read, engine.target, start.blockNumber)).strategies[0];
  await send(engine.setTrigger(id, bot.address));
  const next = structuredClone(policy);
  next.nonce++;
  next.expiry += 600;
  next.initialTrigger = bot.address;
  next.stages[0].conditions[0].value = 49n * unit;
  next.stages[0].conditions[1].value = 20_000_000;
  next.stages[0].actions[0].maxSize = unit / 2n;
  const newId = await engine.digest(next);
  const sig = await sign(next);
  const tx = await send(engine.updateStrategy(id, next, sig));
  assert.deepEqual([...tx.logs.find(l => l.fragment?.name === 'StrategyUpdated').args], [id, newId, owner.address]);
  assert.equal((await engine.progress(id)).state, 6n);
  assert.equal((await engine.progress(newId)).state, 1n);
  assert.equal(await engine.reserved(wallet.target), newId);
  assert.equal(await engine.reserved(owner.address), newId);
  assert.equal(await engine.allowedTrigger(newId), bot.address);
  assert.equal((await simulate(read, old, bot.address)).status, 'inactive');
  await rejected(simulateBot());
  await rejected(engine.connect(bot).execute.staticCall(next, intent));
  await rejected(engine.updateStrategy.staticCall(id, next, sig));
  const scan = await discover(read, engine.target, start.blockNumber);
  assert.deepEqual(scan.changes, [{ status: 'updated', id, newId, owner: owner.address.toLowerCase() }]);
  assert.deepEqual(scan.strategies.map(s => s.id), [newId]);
  const [current] = scan.strategies;
  const nextIntent = await engine.orderIntent(newId, 0, 0);
  assert.equal((await simulate(read, current, other.address)).status, 'restricted');
  assert.equal((await simulate(read, current, bot.address)).intent, nextIntent);
  await send(engine.connect(bot).execute(next, nextIntent));
  assert.equal((await engine.receipts(nextIntent)).size, unit / 2n);
  assert.equal(await mock.requests(), 1n);
});

test('V1 Core | invalid update rolls back cancellation, caller policy, nonce and reservations', async () => {
  const start = await register();
  await send(engine.setTrigger(id, bot.address));
  const binding = await engine.registeredBinding(wallet.target);
  const next = { ...policy, nonce: policy.nonce + 1, initialTrigger: bot.address };
  const sig = await sign(next);
  for (const outsider of [admin, bot, other]) {
    await rejected(engine.connect(outsider).cancel.staticCall(id));
    await rejected(engine.connect(outsider).updateStrategy.staticCall(id, next, sig));
  }
  await rejected(engine.updateStrategy.staticCall(id, next, await sign(next, other)));
  for (const diff of [{ nonce: policy.nonce }, { source: other.address }, { initialTrigger: ZeroAddress },
    { expiry: await now() }, { stages: [] }]) {
    const bad = { ...next, ...diff };
    await rejected(engine.updateStrategy.staticCall(id, bad, await sign(bad)));
  }
  const invalid = structuredClone(next);
  invalid.stages[0].actions[0].leverage = 5;
  await rejected(send(engine.updateStrategy(id, invalid, await sign(invalid), { gasLimit: 2_000_000 })));
  assert.equal(await engine.used(owner.address, next.nonce), false);
  assert.equal(await engine.reserved(wallet.target), id);
  assert.equal(await engine.reserved(owner.address), id);
  assert.equal(await engine.registeredBinding(wallet.target), binding);
  assert.equal(await engine.allowedTrigger(id), bot.address);
  assert.equal((await engine.progress(id)).state, 1n);
  assert.equal(await simulateBot(), intent);
  assert.deepEqual((await discover(read, engine.target, start.blockNumber)).changes, []);
  await read('evm_increaseTime', [3601]);
  await read('evm_mine');
  const fresh = { ...next, expiry: await now() + 600 };
  await rejected(engine.updateStrategy.staticCall(id, fresh, await sign(fresh)));
  await rejected(engine.cancel.staticCall(id));
  await send(engine.expire(id));
});

test('V1 Core | submission wins the race, settled exposure stays reserved on cancellation of later actions', async () => {
  const second = await create();
  const actions = policy.stages[0].actions;
  actions.push({ ...actions[0], hedge: second.target });
  await register();
  const next = { ...policy, nonce: policy.nonce + 1 };
  const sig = await sign(next);
  await execute();
  await rejected(engine.cancel.staticCall(id));
  await rejected(engine.updateStrategy.staticCall(id, next, sig));
  assert.equal(await engine.pending(id), intent);
  assert.equal(await engine.reservedRoyalty(intent), 30_000n);
  await send(mock.position(wallet.target, -100, 50_000_000));
  await send(mock.next());
  await send(engine.reconcile(intent));
  await rejected(engine.updateStrategy.staticCall(id, next, sig));
  await send(engine.cancel(id));
  assert.equal((await engine.progress(id)).state, 6n);
  assert.equal(await engine.claimable(bot.address), 7_500n);
  assert.equal(await engine.reserved(owner.address), id);
  assert.equal(await engine.reserved(wallet.target), id);
  await rejected(engine.connect(bot).execute.staticCall(policy, await engine.orderIntent(id, 0, 1)));
  await read('evm_increaseTime', [2]);
  await send(mock.next());
  await rejected(engine.releaseClosed.staticCall(id));
  await send(mock.position(wallet.target, 0, 0));
  await send(mock.next());
  await send(engine.releaseClosed(id));
  for (const account of [owner.address, wallet.target, second.target])
    assert.equal(await engine.reserved(account), ZeroHash);
});

test('V1 Core | documented input signs and registers against the deployed engine with the same domain and fee ceiling', async t => {
  const { readFileSync, writeFileSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { prepareHedge } = await import('../scripts/v1-hedge.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'eave-hedge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'input.json');
  const example = JSON.parse(readFileSync('docs/V1-HEDGE.md', 'utf8').split('```json')[1].split('```')[0]);
  Object.assign(example, { owner: owner.address, hedges: [wallet.target], engine: engine.target, at: Math.floor(Date.now()/1000) });
  example.plan.expiry = example.at + 3600;
  writeFileSync(path, JSON.stringify(example));
  const args = ['--plan', path];
  const input = await prepareHedge(args);
  assert.equal(input.totalFeeLimitE6, 30_000n);
  assert.equal(input.id, await engine.digest(input.message));
  const wrong = await other.signTypedData(input.domain, input.types, input.message);
  await assert.rejects(prepareHedge([...args, wrong], { artifacts }), /sign/);
  const signature = await owner.signTypedData(input.domain, input.types, input.message);
  const { transaction } = await prepareHedge([...args, signature], { artifacts });
  await send(owner.sendTransaction(transaction));
  assert.equal(await engine.reserved(owner.address), input.id);
  assert.equal((await engine.progress(input.id)).state, 1n);

  example.nonce = String(BigInt(example.nonce) + 1n);
  example.plan.blocks[0].value = '51';
  writeFileSync(path, JSON.stringify(example));
  const edit = ['--update', input.id, path];
  const next = await prepareHedge(edit);
  assert.equal(next.previousId, input.id);
  await assert.rejects(prepareHedge([...edit, signature], { artifacts }), /sign/);
  const signed = await owner.signTypedData(next.domain, next.types, next.message);
  const update = await prepareHedge([...edit, signed], { artifacts });
  const changed = await send(owner.sendTransaction(update.transaction));
  assert.equal(await engine.reserved(owner.address), next.id);
  const cancel = await prepareHedge(['--cancel', engine.target, owner.address, next.id]);
  assert.equal(cancel.broadcast, false);
  await send(owner.sendTransaction(cancel.transaction));
  await rejected(engine.cancel.staticCall(next.id));
  assert.equal(await engine.reserved(wallet.target), ZeroHash);
  assert.equal(await engine.reserved(owner.address), ZeroHash);
  assert.equal(await engine.registeredBinding(wallet.target), ZeroHash);
  assert.equal(await token.balanceOf(engine.target), 0n);
  const found = await discover(read, engine.target, changed.blockNumber);
  assert.deepEqual(found.strategies, []);
  assert.deepEqual(found.changes, [
    { status: 'updated', id: input.id, newId: next.id, owner: owner.address.toLowerCase() },
    { status: 'cancelled', id: next.id, owner: owner.address.toLowerCase() },
  ]);
});

test('V1 stages | IF AND THEN → IF THEN → AND THEN resets, inherits and rechecks before each IOC', async t => {
  const { hedgePlan } = await import('../scripts/v1-hedge.mjs');
  const wallets = [wallet, await create(), await create()];
  const bid = (op, value) => ({ kind: 'if', asset: 'HYPE', field: 'bid', op, value });
  const spread = value => ({ kind: 'and', asset: 'HYPE', field: 'spread', op: 'le', value });
  const sell = { kind: 'then', asset: 'HYPE', leverage: 10, ratio: 25,
    limits: { maxSize: '1', floor: '48', maxUsd: '60', slippage: '0.5', budgetUsd: '7' } };
  const at = await now();
  const signed = hedgePlan({
    engine: engine.target, owner: owner.address, hedges: wallets.map(w => w.target), nonce: '123', at,
    plan: { version: 2, network: 'testnet', expiry: at + 3600, blocks: [
      bid('ge', '50.1'), spread('0.1'), sell, bid('le', '50'), sell, spread('0.05'), sell,
    ] },
  }, at);
  policy = signed.message;
  const [first, second, third] = policy.stages;
  assert.deepEqual(policy.stages.map(s => s.conditions.map(c => c.join)), [[0, 1], [0], [0, 1]]);
  assert.deepEqual(third.conditions[0], second.conditions[0]);
  assert.notDeepEqual(first.conditions[0], second.conditions[0]);
  await send(token.approve(engine.target, signed.totalFeeLimitE6));
  const { blockNumber: fromBlock } = await register();
  assert.equal(id, signed.id);
  const { strategies: [discovered] } = await discover(read, engine.target, fromBlock);
  let clock = (await now()) * 1000;
  t.mock.method(Date, 'now', () => clock);
  const monitor = createFactoryTrigger(read, { factory: factory.target, caller: bot.address, fromBlock });
  const tick = async () => {
    clock = (await now()) * 1000;
    return monitor.tick();
  };
  async function waitFor(stage, status) {
    const scan = await tick();
    assert.equal(scan.matched, 0);
    assert.equal(scan.evaluated, 0);
    assert.deepEqual(scan.failures, []);
    assert.equal((await simulate(read, discovered, bot.address)).status, status);
    const current = await engine.orderIntent(id, stage, 0);
    await rejected(engine.connect(bot).execute.staticCall(policy, current));
    assert.equal(await engine.reservedRoyalty(current), 0n);
    assert.equal(await mock.requests(), BigInt(stage));
  }
  async function fill(stage) {
    const current = await engine.orderIntent(id, stage, 0);
    const { results: [candidate] } = await tick();
    assert.equal(candidate?.intent, current);
    assert.equal(candidate.stage, stage);
    assert.equal(candidate.action, 0);
    await monitor.dispatch(candidate, tx => send(bot.sendTransaction(tx)));
    assert.equal(await wallets[stage].openedIntent(), current);
    assert.equal(await mock.requests(), BigInt(stage + 1));
    assert.equal((await tick()).marketReads, 0);
    let replayed = false;
    await assert.rejects(monitor.dispatch(candidate, () => { replayed = true; }));
    assert.equal(replayed, false);
    if (stage < 2) {
      const future = await engine.orderIntent(id, stage + 1, 0);
      await rejected(engine.connect(bot).execute.staticCall(policy, future));
    }
    await send(mock.position(wallets[stage].target, -100, 50_000_000));
    await send(mock.next());
    await send(engine.reconcile(current));
    await read('evm_increaseTime', [2]);
    await send(mock.next());
    await rejected(engine.connect(bot).execute.staticCall(policy, current));
  }

  // The second IF already matches at 50. It cannot bypass the first stage.
  await waitFor(0, 'waiting-if');
  await send(mock.book(501_000, 502_000));
  await waitFor(0, 'waiting-and');
  await send(mock.book(501_000, 501_100));
  await fill(0);
  await waitFor(1, 'waiting-if');
  // Both old checks and the future spread check fail. Only the new IF matters.
  await send(mock.book(500_000, 502_000));
  await fill(1);
  await waitFor(2, 'waiting-and');
  // The inherited IF must still hold when the spread narrows.
  await send(mock.book(501_000, 501_100));
  await waitFor(2, 'waiting-if');
  await send(mock.book(500_000, 500_100));
  await fill(2);
  assert.equal((await tick()).tracked, 0);
  assert.equal((await engine.progress(id)).state, 3n);
  assert.equal(await engine.claimable(treasury.address), 52_500n);
  assert.equal(await engine.claimable(bot.address), 22_500n);
  assert.equal(await engine.claimable(owner.address), 15_000n);
});

test('factory trigger | shared quote, owner edits, cancellation race, one provider transaction and no replay', async t => {
  const { blockNumber: fromBlock } = await register();
  let nowMs = (await now()) * 1000;
  t.mock.method(Date, 'now', () => nowMs);
  let attempts = 0, quotes = 0, sends = 0;
  const monitor = createFactoryTrigger((method, params) => {
    if (method === 'eth_call') {
      const data = params[0].data;
      if (data.startsWith(ABI.execute)) attempts++;
      if (data.startsWith(ABI.readFor)) quotes++;
    }
    return read(method, params);
  }, { factory: factory.target, caller: bot.address, fromBlock });
  const tick = async () => {
    nowMs = (await now()) * 1000;
    return monitor.tick();
  };
  await send(mock.book(500_000, 502_000));
  const missed = await tick();
  assert.equal(missed.sequence, engine.target.toLowerCase());
  assert.equal(missed.tracked, 1);
  assert.equal(missed.matched, 0);
  assert.equal(attempts, 0);
  assert.equal(quotes, 1);
  await send(mock.book(500_000, 500_100));
  const [stale] = (await tick()).results;
  assert.equal(stale.intent, intent);
  assert.equal(quotes, 2);
  assert.equal(attempts, 1);
  const next = { ...policy, nonce: 124 };
  const newId = await engine.digest(next);
  await send(engine.updateStrategy(id, next, await sign(next)));
  const submit = async tx => {
    sends++;
    assert.equal(tx.to, engine.target.toLowerCase());
    assert.equal(tx.from, bot.address.toLowerCase());
    assert.equal(tx.chainId, 998);
    return send(bot.sendTransaction(tx));
  };
  await assert.rejects(monitor.dispatch(stale, submit));
  assert.equal(sends, 0);
  const replaced = await tick();
  assert.equal(replaced.changes[0].newId, newId);
  assert.equal(replaced.tracked, 1);
  assert.equal(replaced.results[0].id, newId);
  await send(engine.setTrigger(newId, other.address));
  assert.equal((await tick()).marketReads, 0);
  await send(engine.setTrigger(newId, bot.address));
  const [current] = (await tick()).results;
  assert.equal(current.intent, await engine.orderIntent(newId, 0, 0));
  const first = monitor.dispatch({ ...current, transaction: { to: other.address } }, submit);
  await assert.rejects(monitor.dispatch(current, submit));
  await first;
  assert.equal(sends, 1);
  assert.equal(await engine.pending(newId), current.intent);
  assert.equal(await engine.intentTrigger(current.intent), bot.address);
  assert.equal((await tick()).marketReads, 0);
  await assert.rejects(monitor.dispatch(current, submit));
  assert.equal(await mock.requests(), 1n);
  await send(mock.position(wallet.target, -100, 50_000_000));
  await send(mock.next());
  await send(engine.reconcile(current.intent));
  assert.equal((await tick()).tracked, 0);
});

test('factory trigger | cancel after scan blocks external handoff and retires the ID', async () => {
  const { blockNumber: fromBlock } = await register();
  const monitor = createFactoryTrigger(read, { factory: factory.target, caller: bot.address, fromBlock });
  const [candidate] = (await monitor.tick()).results;
  assert.equal(candidate.intent, intent);
  await send(engine.cancel(id));
  let sent = false;
  await assert.rejects(monitor.dispatch(candidate, () => { sent = true; }));
  assert.equal(sent, false);
  const page = await monitor.tick();
  assert.equal(page.tracked, 0);
  assert.equal(page.changes[0].status, 'cancelled');
  assert.equal(await mock.requests(), 0n);
});

test('V1 treasury | only the factory owner proposes, only the proposed wallet accepts', async () => {
  assert.equal(await factory.owner(), admin.address);
  assert.equal(await factory.treasury(), treasury.address);
  assert.equal(await engine.treasury(), treasury.address);
  assert.equal(await factory.pendingTreasury(), ZeroAddress);
  const manager = factory.connect(admin);
  for (const invalid of [ZeroAddress, engine.target, factory.target, usdc, treasury.address])
    await rejected(manager.proposeTreasury.staticCall(invalid));
  for (const caller of [owner, bot, other, treasury])
    await rejected(factory.connect(caller).proposeTreasury.staticCall(other.address));
  const proposed = await send(manager.proposeTreasury(other.address));
  assert.deepEqual([...proposed.logs.find(l => l.fragment?.name === 'TreasuryProposed').args],
    [treasury.address, other.address]);
  assert.equal(await engine.treasury(), treasury.address);
  await rejected(manager.proposeTreasury.staticCall(bot.address));
  await rejected(factory.connect(other).cancelTreasuryProposal.staticCall());
  for (const caller of [admin, treasury, owner, bot]) await rejected(factory.connect(caller).acceptTreasury.staticCall());
  const cancelled = await send(manager.cancelTreasuryProposal());
  assert.equal(cancelled.logs.find(l => l.fragment?.name === 'TreasuryProposalCancelled').args.candidate, other.address);
  await rejected(manager.cancelTreasuryProposal.staticCall());
  await rejected(factory.connect(other).acceptTreasury.staticCall());
  await send(manager.proposeTreasury(other.address));
  const accepted = await send(factory.connect(other).acceptTreasury());
  assert.deepEqual([...accepted.logs.find(l => l.fragment?.name === 'TreasuryChanged').args],
    [treasury.address, other.address]);
  assert.equal(await factory.pendingTreasury(), ZeroAddress);
  assert.equal(await factory.treasury(), other.address);
  assert.equal(await engine.treasury(), other.address);
  assert.equal(await factory.owner(), admin.address);
  assert.equal(await wallet.owner(), owner.address);
  await rejected(factory.connect(other).acceptTreasury.staticCall());
  await rejected(wallet.connect(admin).withdrawUSDC.staticCall(false, 1, 1));
  await rejected(wallet.connect(other).withdrawUSDC.staticCall(false, 1, 1));
});

test('V1 treasury | transfer of factory ownership revokes an outstanding treasury proposal', async () => {
  const manager = factory.connect(admin);
  await rejected(manager.renounceOwnership.staticCall());
  for (const invalid of [engine.target, factory.target, admin.address, usdc])
    await rejected(manager.transferOwnership.staticCall(invalid));
  await send(manager.proposeTreasury(other.address));
  await send(manager.transferOwnership(bot.address));
  await rejected(factory.connect(bot).cancelTreasuryProposal.staticCall());
  await rejected(factory.connect(other).acceptOwnership.staticCall());
  await send(factory.connect(bot).acceptOwnership());
  assert.equal(await factory.owner(), bot.address);
  assert.equal(await factory.pendingTreasury(), ZeroAddress);
  assert.equal(await engine.treasury(), treasury.address);
  await rejected(factory.connect(other).acceptTreasury.staticCall());
  await rejected(manager.proposeTreasury.staticCall(other.address));
  await send(factory.connect(bot).proposeTreasury(other.address));
  await send(factory.connect(other).acceptTreasury());
  assert.equal(await engine.treasury(), other.address);
});

test('V1 treasury | consecutive THENs pin their own treasury before settlement and preserve claims', async () => {
  const second = await create();
  const actions = policy.stages[0].actions;
  actions.push({ ...actions[0], hedge: second.target });
  await send(token.approve(engine.target, 60_000));
  await register();
  await send(factory.connect(admin).proposeTreasury(other.address));
  await send(mock.pause(true));
  await rejected(send(engine.connect(bot).execute(policy, intent, { gasLimit: 2_000_000 })));
  assert.equal(await engine.intentTreasury(intent), ZeroAddress);
  await send(mock.pause(false));
  const first = await execute();
  assert.deepEqual([...first.logs.find(l => l.fragment?.name === 'TreasuryBound').args], [intent, treasury.address]);
  await send(factory.connect(other).acceptTreasury());
  assert.equal(await engine.intentTreasury(intent), treasury.address);
  assert.equal(await engine.reservedRoyalty(intent), 30_000n);
  await send(mock.position(wallet.target, -100, 50_000_000));
  await send(mock.next());
  await send(engine.reconcile(intent));
  assert.equal(await engine.claimable(treasury.address), 17_500n);
  assert.equal(await engine.claimable(other.address), 0n);
  await read('evm_increaseTime', [2]);
  await send(mock.next());
  const next = await engine.orderIntent(id, 0, 1);
  await send(engine.connect(bot).execute(policy, next));
  assert.equal(await engine.intentTreasury(next), other.address);
  await send(mock.position(second.target, -100, 50_000_000));
  await send(mock.next());
  await send(engine.reconcile(next));
  await send(engine.reconcile(intent));
  for (const [who, amount] of [[treasury, 17_500n], [other, 17_500n], [bot, 15_000n], [owner, 10_000n]]) {
    assert.equal(await engine.claimable(who.address), amount);
    const before = await token.balanceOf(who.address);
    await send(engine.connect(who).claimRoyalty());
    assert.equal(await token.balanceOf(who.address), before + amount);
    await rejected(engine.connect(who).claimRoyalty.staticCall());
  }
  assert.equal(await token.balanceOf(engine.target), 0n);
});

test('V1 treasury | shortfall stays with original beneficiaries after claims and rotation', async () => {
  await register();
  await execute();
  await send(mock.position(wallet.target, -100, 61_000_000));
  await send(mock.next());
  await send(engine.reconcile(intent));
  await send(engine.connect(treasury).claimRoyalty());
  await send(factory.connect(admin).proposeTreasury(other.address));
  await send(factory.connect(other).acceptTreasury());
  await send(token.mint(admin.address, 500));
  await send(token.connect(admin).approve(factory.target, 500));
  await send(factory.connect(admin).sponsorShortfall(intent));
  assert.equal(await engine.claimable(other.address), 0n);
  assert.equal(await engine.claimable(treasury.address), 350n);
  assert.equal(await engine.claimable(bot.address), 9_150n);
  await send(engine.connect(treasury).claimRoyalty());
  assert.equal(await token.balanceOf(treasury.address), 21_350n);
});

test('V1 treasury | CLI verifies both contract links and simulates each unsigned call', async () => {
  const { prepareHedge } = await import('../scripts/v1-hedge.mjs');
  const prep = (mode, ...args) => prepareHedge([mode, factory.target, ...args], { rpc: read });
  const state = await prep('--treasury');
  assert.equal(state.broadcast, false);
  assert.equal(state.engine, engine.target);
  assert.equal(state.owner, admin.address);
  assert.equal(state.treasury, treasury.address);
  assert.equal(state.pendingTreasury, ZeroAddress);
  await assert.rejects(prep('--propose-treasury', owner.address, other.address), /Unauthorized/);
  await assert.rejects(prep('--propose-treasury', admin.address, factory.target));
  const propose = await prep('--propose-treasury', admin.address, other.address);
  assert.equal(propose.candidate, other.address);
  assert.equal(await factory.pendingTreasury(), ZeroAddress);
  await send(admin.sendTransaction(propose.transaction));
  await assert.rejects(prep('--accept-treasury', bot.address), /Unauthorized/);
  const cancel = await prep('--cancel-treasury', admin.address);
  await send(admin.sendTransaction(cancel.transaction));
  await assert.rejects(prep('--accept-treasury', other.address), /Unauthorized/);
  await send(admin.sendTransaction(propose.transaction));
  const accept = await prep('--accept-treasury', other.address);
  await send(other.sendTransaction(accept.transaction));
  assert.equal((await prep('--treasury')).treasury, other.address);
});
