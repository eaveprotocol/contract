// All writes here go to an isolated loopback Anvil with random accounts.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { getAddress, toBeHex, toQuantity } from 'ethers';
import { compileFiles } from '../scripts/compile.mjs';
import { reviewAccount } from '../scripts/account-testnet.mjs';
import { deploymentServer } from '../scripts/sign/server.mjs';
import { localChain } from './local-hyperevm.mjs';

test('the account signer is isolated from V1 and cannot start on mainnet', async t => {
  assert.throws(() => deploymentServer(999, null, null, null, undefined, true));
  const server = deploymentServer(998, null, null, undefined, undefined, true);
  t.after(() => server.close());
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const page = await (await fetch(url)).text();
  assert.match(page,/AccountFactory/);
  assert.doesNotMatch(page,/EavefiStrategyFactory/);
});

test('rehearse strategy accounts on isolated 998 and verify all six runtimes', async t => {
  const local = await localChain(t, 998);
  const { UnifiedMarketsFixture: fixture } = compileFiles(['tests/UnifiedMarketsFixture.sol'], () => {});
  for (const id of ['0x'+'3'.repeat(40), '0x2b3370ee501b4a559b57d449569354196457d8ab', 0x810])
    await local('anvil_setCode', [toBeHex(id,20),fixture.runtime]);
  const deployer = getAddress((await local('eth_accounts'))[0]);
  const nonce = 10;
  await local('anvil_setNonce', [deployer, toQuantity(nonce)]);
  await local('evm_mine');
  const rpc = (method, params) => {
    if (method === 'eth_usingBigBlocks') return true;
    if (method === 'eth_bigBlockGasPrice') return local('eth_gasPrice');
    assert.match(method, /^eth_(get[A-Za-z]+|call|chainId|blockNumber|estimateGas)$/);
    return local(method, params);
  };
  const state = { deployer, nonce, hashes: [] };
  const override = (name, value) => (m, p) => m === name ? value : rpc(m, p);
  await assert.rejects(reviewAccount(override('eth_chainId','0x3e7'), state));
  await assert.rejects(reviewAccount(override('eth_call', toBeHex(0,32)), state), /Inactive Core/);
  const off = await reviewAccount(override('eth_usingBigBlocks',false), state);
  assert.equal(off.needsBigBlocks, true);
  assert.equal(off.request, null);
  for (let i = 0; i < 5; i++) {
    const result = await reviewAccount(rpc, i ? state : { ...state, nonce: null });
    assert.equal(result.step, i);
    const tx = result.request;
    assert.equal(tx.chainId, '0x3e6');
    assert.equal(tx.nonce, toQuantity(nonce + i));
    assert.equal(tx.value, '0x0');
    assert.equal(tx.to, i === 4 ? result.binding.factory : undefined);
    const hash = await local('eth_sendTransaction', [tx]);
    state.hashes.push(hash);
    let receipt;
    for (let attempt = 0; attempt < 120 && !receipt; attempt++) {
      receipt = await local('eth_getTransactionReceipt', [hash]);
      if (!receipt) await delay(30);
    }
    assert(receipt, 'Local transaction did not confirm');
    assert.equal(receipt.status, '0x1');
    t.diagnostic(result.name + ' · ' + Number(receipt.gasUsed) + ' gas');
  }
  const { verified, request } = await reviewAccount(rpc, state);
  assert.equal(request, null);
  assert.equal(verified.chainId, 998);
  assert.equal(verified.accountModel, 1);
  assert.equal(verified.sourceFactory, undefined);
  assert.equal(verified.owner, deployer);
  assert.equal(verified.treasury, deployer);
  assert.equal(Object.keys(verified.runtime).length, 6);
  assert.deepEqual(verified.transactions.map(x => x.hash), state.hashes);
  await assert.rejects(reviewAccount(rpc, { ...state, hashes:[...state.hashes].reverse() }));
});
