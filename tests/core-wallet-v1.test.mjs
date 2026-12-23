// Local Anvil and a simulated asynchronous Core ledger. No external RPC or funded account.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { AbiCoder, Contract, ContractFactory, JsonRpcProvider, ZeroAddress, concat, getCreate2Address, id, keccak256, toBeHex } from 'ethers';
import { compileWallet } from '../scripts/compile.mjs';
import { prepare } from '../scripts/v1-wallet.mjs';
import { prepareFactory } from '../scripts/v1-factory.mjs';

const writer = '0x3333333333333333333333333333333333333333';
const usdc = 1_000_000n;
const max = (2n ** 64n - 1n) / 100n;
const send = async tx => (await tx).wait();
const denied = (promise, signature) => assert.rejects(promise, error =>
  error.code === 'CALL_EXCEPTION' && error.data?.slice(0, 10) === id(signature).slice(0, 10));
let anvil, rpc, owner, other, deployer, mock, factory, artifacts, base;

before(async () => {
  artifacts = compileWallet({ fixtures: true });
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
  [deployer, owner, other] = await rpc.listAccounts();
  const { EavefiCoreWalletFactoryV1, CoreWalletFixture } = artifacts;
  for (const endpoint of [writer, 0x801, 0x803, 0x809, 0x810])
    await rpc.send('anvil_setCode', [toBeHex(endpoint, 20), CoreWalletFixture.runtime]);
  mock = new Contract(writer, CoreWalletFixture.abi, deployer);
  await send(mock.advance());
  await send(mock.seed(owner.address, true, 10n * usdc, 0, 0));
  const deploy = new ContractFactory(EavefiCoreWalletFactoryV1.abi, EavefiCoreWalletFactoryV1.bytecode, deployer);
  factory = (await (await deploy.deploy()).waitForDeployment()).connect(owner);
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

async function create(user = owner) {
  const tx = await send(factory.connect(user).create());
  const address = await factory.walletOf(user.address);
  const event = tx.logs.find(log => log.fragment?.name === 'WalletCreated');
  assert.deepEqual([...event.args], [user.address, address]);
  return new Contract(address, artifacts.EavefiCoreWalletV1.abi, user);
}

test('one wallet per direct caller, isolated ownership, no deployer privileges or EVM payment', async () => {
  await denied(factory.connect(other).create.staticCall(), 'InactiveAccount()');
  assert.equal(await factory.walletOf(other.address), ZeroAddress);
  const wallet = await create();
  await denied(factory.create.staticCall(), 'WalletExists()');
  await send(mock.seed(other.address, true, usdc, 0, 0));
  const second = await create(other);
  assert.notEqual(second.target, wallet.target);
  assert.equal(await wallet.factory(), factory.target);
  assert.equal(await wallet.owner(), owner.address);
  assert.equal(await second.owner(), other.address);
  await send(mock.funding(owner.address, wallet.target, 2n * usdc, false));
  for (const sender of [other, deployer])
    await denied(wallet.connect(sender).withdrawUSDC.staticCall(false, usdc, 1), 'Unauthorized()');
  await assert.rejects(owner.call({ to: wallet.target, value: 1n }), { code: 'CALL_EXCEPTION' });
  assert.equal((await second.balances()).walletActive, false);
  assert.equal(await mock.submitted(), 0n);
});

test('wallet address survives intervening creations and depends on chain, factory and caller', async () => {
  const abi = AbiCoder.defaultAbiCoder();
  const predicted = (chain, parent, user) => getCreate2Address(
    parent, keccak256(abi.encode(['uint256', 'address'], [chain, user])),
    keccak256(concat([artifacts.EavefiCoreWalletV1.bytecode, abi.encode(['address'], [user])])),
  );
  const expected = predicted(998, factory.target, owner.address);
  assert.equal(await factory.create.staticCall(), expected);
  assert.equal(await factory.walletOf(owner.address), ZeroAddress);
  await send(mock.seed(other.address, true, usdc, 0, 0));
  const second = await create(other);
  assert.equal(second.target, predicted(998, factory.target, other.address));
  assert.equal((await create()).target, expected);
  assert.notEqual(expected, predicted(999, factory.target, owner.address));
  const F = artifacts.EavefiCoreWalletFactoryV1;
  const alt = await new ContractFactory(F.abi, F.bytecode, owner).deploy();
  await alt.waitForDeployment();
  await send(alt.create());
  const altWallet = await alt.walletOf(owner.address);
  assert.equal(altWallet, predicted(998, alt.target, owner.address));
  assert.notEqual(altWallet, expected);
});

test('a smart account is the owner and Core recipient even when its controller initiates the transaction', async () => {
  const caller = artifacts.WalletCallerFixture;
  const account = await new ContractFactory(caller.abi, caller.bytecode, owner).deploy();
  await account.waitForDeployment();
  await send(mock.seed(account.target, true, 0, 0, 0));
  await send(account.forward(factory.target, factory.interface.encodeFunctionData('create')));
  assert.equal(await factory.walletOf(owner.address), ZeroAddress);
  const wallet = new Contract(await factory.walletOf(account.target), artifacts.EavefiCoreWalletV1.abi, owner);
  assert.equal(await wallet.owner(), account.target);
  await send(mock.funding(owner.address, wallet.target, 2n * usdc, false));
  await denied(wallet.withdrawUSDC.staticCall(false, usdc, 1), 'Unauthorized()');
  const request = wallet.interface.encodeFunctionData('withdrawUSDC', [false, usdc, 1]);
  await send(account.forward(wallet.target, request));
  await send(mock.process(true));
  await send(mock.advance());
  await denied(wallet.acknowledgeWithdrawal.staticCall(1), 'Unauthorized()');
  await send(account.forward(wallet.target, wallet.interface.encodeFunctionData('acknowledgeWithdrawal', [1])));
  assert.equal(await mock.perpsE6(account.target), usdc);
  assert.equal(await mock.perpsE6(owner.address), 8n * usdc);
});

test('a failed constructor leaves no mapping or code and can be retried after activation', async () => {
  const tryCreate = () => factory.connect(other).create({ gasLimit: 1_500_000 });
  await assert.rejects(send(tryCreate()), { code: 'CALL_EXCEPTION' });
  assert.equal(await factory.walletOf(other.address), ZeroAddress);
  await send(mock.seed(other.address, true, usdc, 0, 0));
  const target = await factory.connect(other).create.staticCall();
  assert.equal(await rpc.getCode(target), '0x');
  assert.equal((await create(other)).target, target);
});

test('duplicate creation and competing withdrawal sources in one block commit once', async () => {
  async function race(to, calls) {
    const nonce = await owner.getNonce();
    const hashes = [];
    await rpc.send('evm_setAutomine', [false]);
    try {
      for (const data of calls) {
        hashes.push(await rpc.send('eth_sendTransaction', [{
          from: owner.address, to, data, gas: '0x16e360', nonce: '0x' + (nonce + hashes.length).toString(16),
        }]));
      }
      await rpc.send('evm_mine', []);
    } finally {
      await rpc.send('evm_setAutomine', [true]);
    }
    const rows = await Promise.all(hashes.map(h => rpc.getTransactionReceipt(h)));
    assert.equal(new Set(rows.map(r => r.blockNumber)).size, 1);
    assert.deepEqual(rows.map(r => r.status), [1, 0]);
    assert.equal(rows[1].logs.length, 0);
  }
  await race(factory.target, Array(2).fill(factory.interface.encodeFunctionData('create')));
  const target = await factory.walletOf(owner.address);
  const wallet = new Contract(target, artifacts.EavefiCoreWalletV1.abi, owner);
  await send(mock.seed(target, true, usdc, usdc * 100n, 0));
  await race(target, [false, true].map(spot => wallet.interface.encodeFunctionData('withdrawUSDC', [spot, usdc, 1])));
  assert.equal(await mock.submitted(), 1n);
  assert.equal(await wallet.nextId(), 2n);
  assert.equal((await wallet.pending()).fromSpot, false);
  await send(mock.process(true));
  assert.equal(await mock.perpsE6(target), 0n);
  assert.equal(await mock.spotE8(target), usdc * 100n);
  assert.equal(await mock.perpsE6(owner.address), 11n * usdc);
});

test('deposit quote creates no credit, actual Core funding pays for activation once', async () => {
  const wallet = await create();
  for (const n of [0n, usdc, max + 1n]) await denied(wallet.quoteDeposit(n), 'InvalidAmount()');
  await denied(wallet.quoteDeposit(11n * usdc), 'InsufficientAvailable()');
  assert.deepEqual([...(await wallet.quoteDeposit(2n * usdc))], [wallet.target, usdc, usdc]);
  assert.deepEqual([...(await wallet.balances())], [1n, true, false, 0n, 0n]);
  await denied(wallet.withdrawUSDC.staticCall(false, 1, 1), 'InactiveAccount()');
  await send(mock.funding(owner.address, wallet.target, 2n * usdc, false));
  assert.deepEqual([...(await wallet.balances())], [1n, true, true, usdc, 0n]);
  assert.deepEqual([...(await wallet.quoteDeposit(1))], [wallet.target, 0n, 1n]);
  await send(mock.funding(owner.address, wallet.target, 1, false));
  assert.equal((await wallet.balances()).perpsE6, usdc + 1n);
  assert.equal(await mock.perpsE6(owner.address), 8n * usdc - 1n);
  assert.equal(await mock.submitted(), 0n);
});

test('perps and spot withdrawals use the correct source, token precision and immutable owner', async () => {
  const wallet = await create();
  await send(mock.seed(wallet.target, true, usdc, 100_000_199, 100_000_000));
  assert.equal((await wallet.balances()).spotE6, 1n);
  for (const n of [0n, max + 1n])
    await denied(wallet.withdrawUSDC.staticCall(false, n, 1), 'InvalidAmount()');
  await denied(wallet.withdrawUSDC.staticCall(true, 2, 1), 'InsufficientAvailable()');
  await denied(wallet.withdrawUSDC.staticCall(false, usdc + 1n, 1), 'InsufficientAvailable()');
  for (const [fromSpot, amount, index] of [[true, 1n, 1n], [false, usdc, 2n]]) {
    const tx = await send(wallet.withdrawUSDC(fromSpot, amount, index));
    const log = mock.interface.parseLog(tx.logs.find(l => l.address === writer));
    const payload = concat(['0x0100000d', AbiCoder.defaultAbiCoder().encode(
      ['address', 'address', 'uint32', 'uint32', 'uint64', 'uint64'],
      [owner.address, ZeroAddress, fromSpot ? 0xffffffff : 0, 0, 0, amount * 100n],
    )]);
    assert.equal(log.name, 'RawAction');
    assert.deepEqual([...log.args], [wallet.target, payload]);
    assert.deepEqual([...(await wallet.pending())], [index, index, amount, fromSpot]);
    await send(mock.process(true));
    await send(mock.advance());
    await send(wallet.acknowledgeWithdrawal(index));
  }
  assert.equal(await mock.spotE8(wallet.target), 100_000_099n);
  assert.equal((await wallet.balances()).spotE6, 0n);
  assert.equal(await mock.perpsE6(wallet.target), 0n);
  assert.equal(await mock.perpsE6(owner.address), 11n * usdc + 1n);
});

test('only the owner can acknowledge a matching pending id on a later Core block', async () => {
  const wallet = await create();
  await send(mock.seed(wallet.target, true, 2n * usdc, 0, 0));
  await denied(wallet.acknowledgeWithdrawal.staticCall(0), 'WrongRequest()');
  await denied(wallet.withdrawUSDC.staticCall(false, usdc, 2), 'WrongRequest()');
  await send(wallet.withdrawUSDC(false, usdc, 1));
  await denied(wallet.acknowledgeWithdrawal.staticCall(1), 'SameCoreBlock()');
  assert.equal(await mock.perpsE6(owner.address), 10n * usdc);
  await send(mock.process(true));
  await send(mock.advance());
  await denied(wallet.connect(other).acknowledgeWithdrawal.staticCall(1), 'Unauthorized()');
  await denied(wallet.acknowledgeWithdrawal.staticCall(2), 'WrongRequest()');
  await denied(wallet.withdrawUSDC.staticCall(false, usdc, 2), 'WithdrawalPending()');
  await denied(wallet.quoteDeposit(usdc), 'WithdrawalPending()');
  await send(wallet.acknowledgeWithdrawal(1));
  assert.equal((await wallet.pending()).id, 0n);
  await denied(wallet.acknowledgeWithdrawal.staticCall(1), 'WrongRequest()');
  await denied(wallet.withdrawUSDC.staticCall(false, usdc, 1), 'WrongRequest()');
  assert.equal(await mock.submitted(), 1n);
});

test('an incoming Core transfer can mask a completed debit without changing the pending request', async () => {
  const wallet = await create();
  await send(mock.seed(wallet.target, true, usdc, 0, 0));
  const tx = await send(wallet.withdrawUSDC(false, usdc, 1));
  const submitted = tx.logs.find(log => log.fragment?.name === 'WithdrawalSubmitted');
  assert.deepEqual([...submitted.args], [1n, 1n, usdc, false]);
  await send(mock.funding(owner.address, wallet.target, usdc, false));
  await send(mock.process(true));
  await send(mock.advance());
  assert.equal((await wallet.balances()).perpsE6, usdc);
  assert.equal((await wallet.pending()).id, 1n);
  const ack = await send(wallet.acknowledgeWithdrawal(1));
  const acknowledged = ack.logs.find(log => log.fragment?.name === 'WithdrawalAcknowledged');
  assert.deepEqual([...acknowledged.args], [1n, 2n]);
  assert.equal(await mock.submitted(), 1n);
  assert.equal(await mock.perpsE6(owner.address), 10n * usdc);
});

test('Writer revert rolls back, delayed Core rejection requires explicit unlock and a fresh id', async () => {
  const wallet = await create();
  await send(mock.seed(wallet.target, true, usdc, 0, 0));
  await send(mock.blockWriter(true));
  await assert.rejects(send(wallet.withdrawUSDC(false, usdc, 1, { gasLimit: 900_000 })), { code: 'CALL_EXCEPTION' });
  assert.equal(await wallet.nextId(), 1n);
  assert.equal((await wallet.pending()).id, 0n);
  await send(mock.blockWriter(false));
  await send(wallet.withdrawUSDC(false, usdc, 1));
  await send(mock.process(false));
  await send(mock.advance());
  assert.equal(await mock.perpsE6(wallet.target), usdc);
  await denied(wallet.withdrawUSDC.staticCall(false, usdc, 2), 'WithdrawalPending()');
  await send(wallet.acknowledgeWithdrawal(1));
  assert.equal(await mock.perpsE6(owner.address), 10n * usdc);
  await denied(wallet.withdrawUSDC.staticCall(false, usdc, 1), 'WrongRequest()');
  await send(wallet.withdrawUSDC(false, usdc, 2));
  await send(mock.process(true));
  assert.equal(await mock.perpsE6(owner.address), 11n * usdc);
});

test('inactive owner, inconsistent spot holds, failing or malformed reads and absent Writer fail closed', async () => {
  const wallet = await create();
  await send(mock.seed(wallet.target, true, usdc, 100, 101));
  await denied(wallet.balances(), 'InvalidRead(address)');
  await denied(wallet.withdrawUSDC.staticCall(true, 1, 1), 'InvalidRead(address)');
  await send(mock.seed(owner.address, false, usdc, 0, 0));
  await denied(wallet.quoteDeposit(1), 'InactiveAccount()');
  await denied(wallet.withdrawUSDC.staticCall(false, 1, 1), 'InactiveAccount()');
  await send(mock.seed(owner.address, true, usdc, 0, 0));
  await send(mock.seed(wallet.target, true, usdc, 100, 0));
  for (const endpoint of [0x801, 0x803, 0x809, 0x810]) {
    await send(mock.setFault(toBeHex(endpoint, 20)));
    await denied(wallet.withdrawUSDC.staticCall(endpoint === 0x801, 1, 1), 'InvalidRead(address)');
  }
  await send(mock.setFault(ZeroAddress));
  await rpc.send('anvil_setCode', [toBeHex(0x801, 20), '0x60016000f3']); // returns one byte
  await denied(wallet.balances(), 'InvalidRead(address)');
  await rpc.send('anvil_setCode', [writer, '0x']);
  await denied(wallet.quoteDeposit(1), 'WriterUnavailable()');
  await denied(wallet.withdrawUSDC.staticCall(false, 1, 1), 'WriterUnavailable()');
  assert.equal(await wallet.nextId(), 1n);
});

test('V1 CLI checks deployed bytecode and prepares owner transactions without broadcasting', async () => {
  const read = (method, params) => {
    assert.ok(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call'].includes(method));
    return rpc.send(method, params);
  };
  const args = ['--factory', factory.target, '--owner', owner.address];
  const ledger = [];
  const run = async (...options) => {
    const { timestamp } = await read('eth_getBlockByNumber', ['latest', false]);
    return prepare([...args, ...options], {
      artifacts, rpc: read, info: () => ledger, now: () => Number(timestamp) * 1000,
    });
  };
  await assert.rejects(run(), /No wallet found/);
  const creation = await run('--create');
  assert.equal(await factory.walletOf(owner.address), ZeroAddress);
  assert.equal(creation.transaction.to, factory.target);
  await send(owner.sendTransaction(creation.transaction));
  await assert.rejects(run('--create'), /already/);
  const wallet = await factory.walletOf(owner.address);
  const quote = await run('--deposit', '2.01');
  assert.equal(quote.broadcast, false);
  assert.equal(quote.action.destination, wallet.toLowerCase());
  assert.equal(quote.action.hyperliquidChain, 'Testnet');
  assert.deepEqual([quote.action.amount, quote.activationEstimate, quote.creditEstimate], ['2.01', '1.0', '1.01']);
  assert.equal(await mock.active(wallet), false);
  await send(mock.funding(owner.address, wallet, 2_010_000, false));
  const withdrawal = await run('--withdraw', '1.01', '--source', 'perps');
  assert.equal(withdrawal.transaction.to, wallet);
  assert.equal(withdrawal.destination.owner, owner.address);
  assert.equal(await mock.submitted(), 0n);
  await send(owner.sendTransaction(withdrawal.transaction));
  assert.equal((await run()).pending.amount, '1.01');
  await assert.rejects(run('--deposit', '1'), /previous Core withdrawal/);
  await assert.rejects(run('--ack', '2'), /withdrawal ID/);
  await send(mock.process(true));
  await send(mock.advance());
  const hash = '0x' + '4'.repeat(64);
  await assert.rejects(run('--receipt', hash), /ledger/);
  const block = await read('eth_getBlockByNumber', ['latest', false]);
  ledger.push({
    time: Number(block.timestamp) * 1000, hash,
    delta: { type: 'send', user: wallet, destination: owner.address, token: 'USDC',
      sourceDex: '', destinationDex: '', amount: '1.01', fee: '0' },
  });
  const history = await run('--receipt', hash);
  assert.equal(history.receipt.net, '1.01');
  assert.equal(history.pending.id, '1');
  const ack = await run('--ack', '1');
  await send(owner.sendTransaction(ack.transaction));
  assert.equal((await run()).pending, null);
  assert.equal(await mock.perpsE6(owner.address), 9n * usdc);
  await rpc.send('anvil_setCode', [wallet, '0x00']);
  await assert.rejects(run('--deposit', '3'), /wallet/);
  await rpc.send('anvil_setCode', [factory.target, '0x00']);
  await assert.rejects(run('--deposit', '3'), /factory/);
});

test('CLI rejects stale or inconsistent creation results, owner mappings and patched immutable words', async () => {
  const args = ['--factory', factory.target, '--owner', owner.address];
  const word = value => AbiCoder.defaultAbiCoder().encode(['address'], [value]);
  let elapsed = 0;
  const run = async (options, override) => {
    const head = await rpc.send('eth_getBlockByNumber', ['latest', false]);
    return prepare([...args, ...options], {
      artifacts, now: () => Number(head.timestamp) * 1000 + elapsed,
      rpc: async (method, params) => {
        const value = await rpc.send(method, params);
        return override(method, params[0], value) ?? value;
      },
    });
  };
  const creation = factory.interface.encodeFunctionData('create');
  await assert.rejects(run(['--create'], (method, tx) => {
    if (method === 'eth_call' && tx.data === creation) return word(other.address);
  }), /simulation/);
  await assert.rejects(run(['--create'], (method, tx) => {
    if (method === 'eth_call' && tx.data === creation) elapsed = 120_000;
  }));
  elapsed = 0;
  const wallet = await create();
  const deposit = ['--deposit', '2'];
  await assert.rejects(run(deposit, (method, tx) => {
    if (method === 'eth_call' && tx.to === factory.target) return word(other.address);
  }), /Wallet differs/);
  for (const suffix of ['00', '00'.repeat(32)]) {
    await assert.rejects(run(deposit, (method, tx, output) => {
      if (method === 'eth_call' && tx.to === factory.target) return output + suffix;
    }), /query result/);
  }
  // Even if both getters still report the right addresses, every use in the code must agree.
  const W = artifacts.EavefiCoreWalletV1;
  for (const [key, refs] of Object.entries(W.immutableReferences)) {
    const wrong = W.immutableNames[key] === 'owner' ? factory.target : owner.address;
    for (const { start } of refs) {
      await assert.rejects(run(deposit, (method, to, code) => {
        if (method !== 'eth_getCode' || to !== wallet.target) return;
        const offset = 2 + start * 2;
        return code.slice(0, offset) + word(wrong).slice(2) + code.slice(offset + 64);
      }), /wallet code/);
    }
  }
  await assert.rejects(run(deposit, (method, tx) => {
    if (method === 'eth_call' && tx.data === wallet.interface.encodeFunctionData('quoteDeposit', [2n * usdc]))
      return wallet.interface.encodeFunctionResult('quoteDeposit', [wallet.target, 0n, 2n * usdc]);
  }), /deposit instructions/);
  await send(mock.seed(wallet.target, true, usdc, 0, 0));
  const withdraw = ['--withdraw', '1', '--source', 'perps'];
  await assert.rejects(run(withdraw, (method, tx) => {
    if (method === 'eth_call' && tx.data === wallet.interface.encodeFunctionData('balances'))
      return wallet.interface.encodeFunctionResult('balances', [1, true, true, 0, usdc]);
  }), /withdrawable/);
  await assert.rejects(run(withdraw, (method, tx) => {
    if (method === 'eth_call' && tx.data === wallet.interface.encodeFunctionData('withdrawUSDC', [false, usdc, 1]))
      return word(other.address);
  }), /simulation/);
});

test('largest representable USDC withdrawal preserves precision and leaves sub-micro spot dust', async () => {
  const wallet = await create();
  const raw = (1n << 64n) - 1n;
  await send(mock.seed(wallet.target, true, 0, raw, 0));
  assert.equal((await wallet.balances()).spotE6, max);
  await denied(wallet.withdrawUSDC.staticCall(true, max + 1n, 1), 'InvalidAmount()');
  await send(wallet.withdrawUSDC(true, max, 1));
  await send(mock.process(true));
  assert.equal(await mock.spotE8(wallet.target), raw % 100n);
  assert.equal(await mock.perpsE6(owner.address), 10n * usdc + max);
});

test('factory deployment rejects unsupported networks', async () => {
  await rpc.send('anvil_setChainId', [31337]);
  try {
    await denied(rpc.call({ data: artifacts.EavefiCoreWalletFactoryV1.bytecode }), 'UnsupportedChain()');
  } finally {
    await rpc.send('anvil_setChainId', [998]);
  }
});

async function deployArtifact(name, ...args) {
  const a = artifacts[name];
  return (await new ContractFactory(a.abi, a.bytecode, deployer).deploy(...args)).waitForDeployment();
}

async function proxyFactory(admin = deployer) {
  const p = await deployArtifact('EavefiCoreWalletFactoryProxy', admin.address);
  return new Contract(p.target, artifacts.EavefiCoreWalletFactory.abi, admin);
}

const implSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const implementation = async proxy => '0x' + (await rpc.getStorage(proxy, implSlot)).slice(-40);
const unauthorizedOwner = 'OwnableUnauthorizedAccount(address)';

test('proxy deploys initialized once, locks the implementation and rejects invalid setup', async () => {
  const f = await proxyFactory(other);
  const impl = new Contract(await implementation(f.target), f.interface, deployer);
  assert.equal(await f.owner(), other.address);
  assert.equal(await f.factoryVersion(), 1n);
  assert.equal(await impl.proxiableUUID(), implSlot);
  await denied(f.initialize.staticCall(deployer.address), 'InvalidInitialization()');
  await denied(impl.initialize.staticCall(deployer.address), 'UUPSUnauthorizedCallContext()');
  await denied(impl.create.staticCall(), 'UUPSUnauthorizedCallContext()');
  await denied(impl.upgradeToAndCall.staticCall(f.target, '0x'), 'UUPSUnauthorizedCallContext()');
  await denied(f.proxiableUUID.staticCall(), 'UUPSUnauthorizedCallContext()');
  const P = artifacts.EavefiCoreWalletFactoryProxy;
  const deploy = new ContractFactory(P.abi, P.bytecode, deployer);
  await denied(rpc.call(await deploy.getDeployTransaction(ZeroAddress)), 'OwnableInvalidOwner(address)');
  await rpc.send('anvil_setChainId', [31337]);
  try {
    await denied(rpc.call(await deploy.getDeployTransaction(owner.address)), 'UnsupportedChain()');
  } finally {
    await rpc.send('anvil_setChainId', [998]);
  }
});

test('two-step factory handover revokes the old admin and only allows compatible upgrades', async () => {
  const f = await proxyFactory(), v2 = await deployArtifact('FactoryNextFixture');
  const wrong = await deployArtifact('WrongFactoryFixture');
  const original = await implementation(f.target);
  await denied(f.renounceOwnership.staticCall(), 'OwnershipRequired()');
  await denied(f.transferOwnership.staticCall(f.target), 'OwnableInvalidOwner(address)');
  await send(f.transferOwnership(other.address));
  await send(f.transferOwnership(ZeroAddress));
  await denied(f.connect(other).acceptOwnership.staticCall(), unauthorizedOwner);
  await send(f.transferOwnership(other.address));
  await denied(f.connect(owner).acceptOwnership.staticCall(), unauthorizedOwner);
  await denied(f.connect(other).upgradeToAndCall.staticCall(v2.target, '0x'), unauthorizedOwner);
  await send(f.connect(other).acceptOwnership());
  assert.equal(await f.pendingOwner(), ZeroAddress);
  await denied(f.upgradeToAndCall.staticCall(v2.target, '0x'), unauthorizedOwner);
  const admin = f.connect(other);
  for (const address of [owner.address, original, f.target])
    await denied(admin.upgradeToAndCall.staticCall(address, '0x'), 'IncompatibleFactory()');
  await denied(admin.upgradeToAndCall.staticCall(wrong.target, '0x'), 'UUPSUnsupportedProxiableUUID(bytes32)');
  assert.equal(await implementation(f.target), original);
  await send(admin.upgradeToAndCall(v2.target, '0x'));
  assert.equal(await f.owner(), other.address);
  assert.equal(await f.factoryVersion(), 2n);
  await denied(admin.upgradeToAndCall.staticCall(original, '0x'), 'IncompatibleFactory()');
});

test('a failed migration reverts atomically; a successful upgrade preserves the factory, wallet and pending exit', async () => {
  const f = await proxyFactory(), v2 = await deployArtifact('FactoryNextFixture');
  const original = await implementation(f.target);
  const user = f.connect(owner);
  await send(user.create());
  const address = await f.walletOf(owner.address);
  const wallet = new Contract(address, artifacts.EavefiCoreWalletV1.abi, owner);
  const before = await rpc.getCode(address);
  assert.equal(await wallet.factory(), f.target);
  await send(mock.funding(owner.address, address, 2n * usdc, false));
  await send(wallet.withdrawUSDC(false, usdc, 1));
  const migrate = n => v2.interface.encodeFunctionData('initializeV2', [n]);
  await assert.rejects(send(f.upgradeToAndCall(v2.target, migrate(0), { gasLimit: 500_000 })), { code: 'CALL_EXCEPTION' });
  assert.equal(await implementation(f.target), original);
  assert.equal(await f.factoryVersion(), 1n);
  await send(f.upgradeToAndCall(v2.target, migrate(42)));
  const upgraded = new Contract(f.target, v2.interface, deployer);
  assert.equal(await upgraded.marker(), 42n);
  await denied(upgraded.initializeV2.staticCall(1), 'InvalidInitialization()');
  assert.equal(await implementation(f.target), v2.target.toLowerCase());
  assert.equal(await upgraded.walletOf(owner.address), address);
  await denied(user.create.staticCall(), 'WalletExists()');
  assert.equal(await rpc.getCode(address), before);
  assert.equal(await wallet.owner(), owner.address);
  assert.equal((await wallet.pending()).id, 1n);
  await send(mock.process(true));
  await send(mock.advance());
  await denied(wallet.connect(deployer).acknowledgeWithdrawal.staticCall(1), 'Unauthorized()');
  await send(wallet.acknowledgeWithdrawal(1));
  await denied(wallet.connect(deployer).withdrawUSDC.staticCall(false, 1, 2), 'Unauthorized()');
  assert.equal(await mock.perpsE6(owner.address), 9n * usdc);
  await send(mock.seed(other.address, true, usdc, 0, 0));
  await send(f.connect(other).create());
  const second = new Contract(await f.walletOf(other.address), wallet.interface, other);
  assert.equal(await second.factory(), f.target);
  assert.equal(await second.owner(), other.address);
});

test('unsigned setup and upgrade verify storage, bytecode and ownership; existing wallets keep independent exits', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'eave-proxy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const next = artifacts.FactoryNextFixture;
  const file = join(dir, 'implementation.json');
  writeFileSync(file, JSON.stringify(next));
  const deps = async () => {
    const head = await rpc.send('eth_getBlockByNumber', ['latest', false]);
    return { artifacts, now: () => Number(head.timestamp) * 1000, rpc: (method, params) => {
      assert.ok(['eth_call', 'eth_getCode', 'eth_getStorageAt', 'eth_getBlockByNumber', 'eth_chainId'].includes(method));
      return rpc.send(method, params);
    } };
  };
  const prepareAdmin = async (signer, ...opts) =>
    prepareFactory(['--from', signer.address, ...opts], await deps());
  const setup = await prepareAdmin(deployer, '--deploy', other.address);
  assert.equal(setup.broadcast, false);
  const receipt = await send(deployer.sendTransaction(setup.transaction));
  const common = ['--factory', receipt.contractAddress];
  const admin = (signer, ...opts) => prepareAdmin(signer, ...common, ...opts);
  const wallet = async (...opts) => prepare([...common, '--owner', owner.address, ...opts], await deps());
  assert.equal((await admin(other)).owner, other.address);
  await send(owner.sendTransaction((await wallet('--create')).transaction));
  const original = (await wallet()).wallet;
  assert.equal((await wallet('--deposit', '2')).action.destination, original.toLowerCase());
  await send(mock.funding(owner.address, original, 2n * usdc, false));
  const deploy = await prepareAdmin(deployer, '--deploy-implementation', file);
  const impl = (await send(deployer.sendTransaction(deploy.transaction))).contractAddress;
  const upgrade = ['--upgrade', impl, '--artifact', file];
  await assert.rejects(admin(deployer, ...upgrade), /admin rights/);
  const tampered = structuredClone(next);
  tampered.storageLayout.storage[0].slot = '5';
  writeFileSync(file, JSON.stringify(tampered));
  await assert.rejects(admin(other, ...upgrade), /layout/);
  writeFileSync(file, JSON.stringify(next));
  await send(other.sendTransaction((await admin(other, ...upgrade)).transaction));
  await assert.rejects(admin(other), /implementation code/);
  await assert.rejects(wallet('--deposit', '1'), /implementation code/);
  const current = ['--current', file];
  assert.equal((await admin(other, ...current)).factoryVersion, '2');
  assert.equal((await wallet(...current, '--deposit', '1')).wallet, original);
  const exit = await wallet('--withdraw', '1', '--source', 'perps');
  assert.equal(exit.transaction.to, original);
  assert.equal(exit.directWalletCheck, true);
  await send(owner.sendTransaction(exit.transaction));
  await send(mock.process(true));
  await send(mock.advance());
  await send(owner.sendTransaction((await wallet('--ack', '1')).transaction));
  assert.equal((await wallet()).pending, null);
  await send(other.sendTransaction((await admin(other, ...current, '--transfer', deployer.address)).transaction));
  await send(deployer.sendTransaction((await admin(deployer, ...current, '--accept')).transaction));
  assert.equal((await admin(deployer, ...current)).owner, deployer.address);
});
