// Local Anvil only, with testnet chain ID and mock HyperCore system addresses.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { AbiCoder, Contract, ContractFactory, JsonRpcProvider, ZeroAddress, concat, toBeHex } from 'ethers';
import solc from 'solc';

const writer = '0x3333333333333333333333333333333333333333';
const coder = AbiCoder.defaultAbiCoder();
const transfer = concat(['0x01000007', coder.encode(['uint64', 'bool'], [1_000_000n, false])]);
const mark = 45_000n * 100_000_000n,
  bid = 44_999n * 100_000_000n;
let anvil, rpc, owner, keeper, outsider, factory, reader, childAbi, mock, base;
const send = async (tx) => (await tx).wait();
const reverts = (promise) => assert.rejects(promise, { code: 'CALL_EXCEPTION' });

function compile() {
  const files = [
    'contracts/IEaveRead.sol',
    'contracts/HyperEVMRead.sol',
    'contracts/testnet/EavefiConditionFactory.sol',
    'tests/CoreFactoryFixture.sol',
  ];
  const output = JSON.parse(
    solc.compile(
      JSON.stringify({
        language: 'Solidity',
        sources: Object.fromEntries(files.map((f) => [f, { content: readFileSync(f, 'utf8') }])),
        settings: {
          viaIR: true,
          optimizer: { enabled: true, runs: 200 },
          evmVersion: 'cancun',
          outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
        },
      }),
    ),
  );
  for (const e of output.errors ?? []) if (e.severity === 'error') assert.fail(e.formattedMessage);
  return Object.assign({}, ...Object.values(output.contracts));
}

before(async () => {
  const { EavefiConditionFactory, EavefiCoreCondition, CoreFactoryFixture, HyperEVMRead } = compile();
  childAbi = EavefiCoreCondition.abi;
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const bin =
    'node_modules/@foundry-rs/anvil-' +
    process.platform +
    '-' +
    (process.arch === 'x64' ? 'amd64' : process.arch) +
    '/bin/anvil' +
    (process.platform === 'win32' ? '.exe' : '');
  anvil = spawn(
    bin,
    [
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--chain-id',
      '998',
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
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }
  rpc = new JsonRpcProvider(url, 998, { staticNetwork: true, pollingInterval: 10, cacheTimeout: -1, batchMaxCount: 1 });
  assert.equal(await rpc.send('eth_chainId', []), '0x3e6');
  const [deployer, user, trigger, other] = await rpc.listAccounts();
  owner = user;
  keeper = trigger;
  outsider = other;
  for (const endpoint of [writer, 0x806, 0x809, 0x80a, 0x80e, 0x810]) {
    const address = endpoint === writer ? endpoint : toBeHex(endpoint, 20);
    await rpc.send('anvil_setCode', [address, '0x' + CoreFactoryFixture.evm.deployedBytecode.object]);
  }
  mock = new Contract(writer, CoreFactoryFixture.abi, deployer);
  await send(mock.prices(450000, 449990));
  const deploy = new ContractFactory(
    EavefiConditionFactory.abi,
    '0x' + EavefiConditionFactory.evm.bytecode.object,
    deployer,
  );
  factory = (await (await deploy.deploy()).waitForDeployment()).connect(owner);
  reader = new Contract(await factory.reader(), HyperEVMRead.abi, rpc);
  base = await rpc.send('evm_snapshot', []);
});
after(() => {
  rpc?.destroy();
  anvil?.kill();
});
beforeEach(async () => {
  assert.equal(await rpc.send('evm_revert', [base]), true);
  base = await rpc.send('evm_snapshot', []);
});

test('HyperEVMRead returns one scaled bid/ask pair for spread without requesting mark or spot', async () => {
  await send(mock.prices(0, 449990));
  const read = async mask => (await reader.readFor(owner.address, [mask, 0, 0, 0])).markets[0];
  for (const mask of [2, 16, 18]) {
    const book = await read(mask);
    assert.equal(book.bid, bid);
    assert.equal(book.ask, mask === 2 ? 0n : bid + 10_000_000n);
    assert.equal(book.mark, 0n);
    assert.equal(book.spotAvailable, false);
    assert.equal(book.maxLeverage, 25n);
  }
  await reverts(read(32));
  await send(mock.prices(450000, 0));
  await reverts(read(16));
  // The bid fits E8 but the ask at the next tick would overflow uint64.
  await send(mock.prices(450000, ((1n << 64n) - 1n) / 10_000_000n));
  await reverts(read(16));
});

async function create(trigger = keeper.address) {
  const receipt = await send(factory.create(mark, bid, trigger));
  const log = receipt.logs.find((l) => l.fragment?.name === 'Created');
  assert.equal(log.args.owner, owner.address);
  const child = new Contract(log.args.instance, childAbi, owner);
  assert.equal(await child.owner(), owner.address);
  assert.equal(await child.trigger(), trigger);
  return child;
}
async function ready(trigger) {
  const child = await create(trigger);
  await send(mock.activate(owner.address));
  await send(mock.activate(child.target));
  await send(child.signUp());
  return child;
}
function checkAction(receipt, child, payload) {
  const logs = receipt.logs.filter((l) => l.address === writer);
  assert.equal(logs.length, 1);
  const { name, args } = mock.interface.parseLog(logs[0]);
  assert.equal(name, 'RawAction');
  assert.equal(args.user, child.target);
  assert.equal(args.data, payload);
}

test('factory assigns each child to the caller and requires both Core accounts and owner signup', async () => {
  const child = await create();
  const other = await create(ZeroAddress);
  assert.notEqual(child.target, other.target);
  await reverts(child.signUp.staticCall());
  await send(mock.activate(child.target));
  await reverts(child.signUp.staticCall());
  await send(mock.activate(owner.address));
  await reverts(other.signUp.staticCall());
  await reverts(child.connect(outsider).signUp.staticCall());
  await reverts(child.connect(keeper).execute.staticCall());
  await send(child.signUp());
  await reverts(child.signUp.staticCall());
});

test('BTC mark AND bid use Core testnet units, reject either miss and allow equality once', async () => {
  const child = await ready(),
    trigger = child.connect(keeper);
  for (const [price, bestBid] of [
    [449999, 449990],
    [450000, 449989],
    [449999, 449989],
  ]) {
    await send(mock.prices(price, bestBid));
    assert.equal((await child.preview())[3], false);
    await reverts(trigger.execute.staticCall());
  }
  await send(mock.prices(450000, 449990));
  assert.deepEqual(Array.from(await child.preview()), [mark, bid, 12345n, true]);
  await reverts(child.connect(outsider).execute.staticCall());
  await reverts(child.execute.staticCall());
  checkAction(await send(trigger.execute()), child, transfer);
  await reverts(trigger.execute.staticCall());
  await reverts(child.cancel.staticCall());
});

test('open triggering tolerates a reverted Writer call and disallows a second submission', async () => {
  const child = await ready(ZeroAddress);
  await send(mock.blockWriter(true));
  await reverts(send(child.connect(keeper).execute({ gasLimit: 1_000_000 })));
  await send(mock.blockWriter(false));
  checkAction(await send(child.connect(outsider).execute()), child, transfer);
  await reverts(child.connect(keeper).execute.staticCall());
});

const usdc = 100_000_000n;
async function seedAccounts(child, perps) {
  await send(mock.seed(child.target, perps, 0));
  await send(mock.seed(owner.address, 3n * usdc, usdc));
  await send(mock.seed(keeper.address, 5n * usdc, 2n * usdc));
}
async function checkBalances(child, perps, spot, returned = 0n) {
  assert.deepEqual(Array.from(await mock.balances(child.target)), [perps, spot]);
  assert.deepEqual(Array.from(await mock.balances(owner.address)), [3n * usdc + returned, usdc]);
  assert.deepEqual(Array.from(await mock.balances(keeper.address)), [5n * usdc, 2n * usdc]);
}
async function processRequest(id, success) {
  const receipt = await send(mock.processRequest(id));
  const result = receipt.logs.find((l) => l.fragment?.name === 'Processed');
  assert.deepEqual(Array.from(result.args), [id, success]);
  await reverts(mock.processRequest.staticCall(id));
}

test('mock Core processes a single contract-funded transfer then sweeps only to the owner', async () => {
  const child = await ready(ZeroAddress);
  await seedAccounts(child, 2n * usdc);
  checkAction(await send(child.connect(keeper).execute()), child, transfer);
  assert.equal(await child.state(), 2n);
  await checkBalances(child, 2n * usdc, 0n);
  await reverts(child.connect(outsider).execute.staticCall());
  await processRequest(1n, true);
  await checkBalances(child, usdc, usdc);
  await reverts(child.connect(keeper).execute.staticCall());
  assert.equal(await mock.submitted(), 1n);

  for (const spot of [true, false]) {
    await reverts(child.connect(keeper).returnUSDC.staticCall(spot, usdc));
    await send(child.returnUSDC(spot, usdc));
  }
  await checkBalances(child, usdc, usdc);
  await processRequest(2n, true);
  await checkBalances(child, usdc, 0n, usdc);
  await processRequest(3n, true);
  await checkBalances(child, 0n, 0n, 2n * usdc);
});

test('mock Core rejection leaves EVM Submitted and never draws on the owner or trigger', async () => {
  const child = await ready();
  const available = usdc - 100n;
  await seedAccounts(child, available);
  checkAction(await send(child.connect(keeper).execute()), child, transfer);
  await processRequest(1n, false);
  assert.equal(await child.state(), 2n);
  await checkBalances(child, available, 0n);
  await reverts(child.connect(keeper).execute.staticCall());
  assert.equal(await mock.submitted(), 1n);

  // The owner can still recover the balance from the original side.
  await send(child.returnUSDC(false, available));
  await processRequest(2n, true);
  await checkBalances(child, 0n, 0n, available);
});

test('only owner can cancel and cancellation blocks the designated trigger', async () => {
  const child = await ready();
  await reverts(child.connect(keeper).cancel.staticCall());
  await send(child.cancel());
  await reverts(child.connect(keeper).execute.staticCall());
});

test('only owner can send spot or perp USDC back to owner perps, in token wei', async () => {
  const child = await ready();
  await send(child.connect(keeper).execute());
  for (const [spot, amount] of [
    [true, 100_000_000n],
    [false, 200_000_000n],
  ]) {
    await reverts(child.connect(keeper).returnUSDC.staticCall(spot, amount));
    const sendAsset = concat([
      '0x0100000d',
      coder.encode(
        ['address', 'address', 'uint32', 'uint32', 'uint64', 'uint64'],
        [owner.address, ZeroAddress, spot ? 0xffffffff : 0, 0, 0, amount],
      ),
    ]);
    checkAction(await send(child.returnUSDC(spot, amount)), child, sendAsset);
  }
});

test('a missing market read blocks a live strategy without consuming its single use', async () => {
  const child = await ready(),
    trigger = child.connect(keeper);
  const markEndpoint = toBeHex(0x806, 20);
  const original = await rpc.getCode(markEndpoint);
  await rpc.send('anvil_setCode', [markEndpoint, '0x']);
  await reverts(send(trigger.execute({ gasLimit: 1_000_000 })));
  assert.equal(await child.state(), 1n);
  await rpc.send('anvil_setCode', [markEndpoint, original]);
  checkAction(await send(trigger.execute()), child, transfer);
});

test('deadline blocks signup and execution but leaves owner recovery available', async () => {
  const unregistered = await create(),
    child = await ready();
  await send(mock.activate(unregistered.target));
  await rpc.send('evm_setNextBlockTimestamp', [Number(await child.deadline())]);
  await rpc.send('evm_mine', []);
  await reverts(unregistered.signUp.staticCall());
  await reverts(child.connect(keeper).execute.staticCall());
  await send(child.returnUSDC(false, 100n));
  assert.equal(await child.state(), 3n);
});

test('only a valid, owner-submitted sweep cancels a pending strategy', async () => {
  const child = await ready();
  await reverts(child.returnUSDC.staticCall(false, 0n));
  await reverts(child.returnUSDC.staticCall(true, 101n));
  await reverts(child.connect(outsider).returnUSDC.staticCall(false, 100n));
  assert.equal(await child.state(), 1n);
  await send(child.returnUSDC(false, 100n));
  assert.equal(await child.state(), 3n);
  await reverts(child.connect(keeper).execute.staticCall());
});
