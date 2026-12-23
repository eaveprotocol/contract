// Offline wallet rehearsal. Only an isolated loopback Anvil may submit transactions.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { getAddress, keccak256, sha256, Signature, Transaction, Wallet, toBeHex, toQuantity } from 'ethers';
import { compileFiles } from '../scripts/compile.mjs';
import { feeToken, prepare } from '../scripts/unified-mainnet.mjs';
import { review } from '../scripts/unified-sign.mjs';
import { checkRelease, checkRestore, checkGas, configuration, executePlan } from '../scripts/unified-env.mjs';
import { preferenceBody } from '../scripts/sign/block-mode.mjs';
import artifacts from '../dist/unified/contracts.json' with { type: 'json' };
import pins from '../dist/unified/pins.json' with { type: 'json' };

async function localChain(t) {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const bin = 'node_modules/@foundry-rs/anvil-' + process.platform + '-' + arch +
    '/bin/anvil' + (process.platform === 'win32' ? '.exe' : '');
  const anvil = spawn(bin, [
    '--host', '127.0.0.1', '--port', String(port), '--chain-id', '999', '--hardfork', 'cancun',
    '--mnemonic-random', '12', '--silent',
  ], { windowsHide: true, stdio: 'ignore' });
  t.after(() => anvil.kill());
  await once(anvil, 'spawn');
  const url = 'http://127.0.0.1:' + port;
  let nextId = 0;
  async function local(method, params = []) {
    const id = ++nextId;
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert(response.ok);
    const reply = await response.json();
    assert.equal(reply.id, id);
    if (reply.error) throw Error(method + ' failed: ' + reply.error.message);
    return reply.result;
  }
  for (let attempt = 0; attempt < 150; attempt++) {
    if (anvil.exitCode !== null) throw Error('Local Anvil stopped during startup');
    if (await local('web3_clientVersion').catch(() => null)) break;
    await delay(30);
  }
  assert.match(await local('web3_clientVersion'), /anvil/i);
  assert.equal(await local('eth_chainId'), '0x3e7');
  return local;
}

test('wallet review on isolated chain 999 verifies four CREATEs and one connection', async t => {
  const local = await localChain(t);
  // Reuse the test quote data for the five market IDs required by checkRegistry on 999.
  const file = 'tests/UnifiedMarketsFixture.sol';
  const content = readFileSync(file, 'utf8')
    .replaceAll('if (id == 3)', 'if (id == 0 || id == 1 || id == 159 || id == 5)')
    .replace('require(id == 712)', 'require(id == 107)')
    .replace('if (id == 10712)', 'if (id == 10107)');
  const { UnifiedMarketsFixture: fixture } = compileFiles([file], () => {}, { sources: { [file]: { content } } });
  for (const id of ['0x' + '3'.repeat(40), feeToken, 0x806, 0x809, 0x80a, 0x80b, 0x80c, 0x80e, 0x810])
    await local('anvil_setCode', [toBeHex(id, 20), fixture.runtime]);
  const deployer = getAddress((await local('eth_accounts'))[0]);
  // Use a nonzero starting nonce to catch decimal/hex and resume errors.
  const nonce = 10;
  await local('anvil_setNonce', [deployer, toQuantity(nonce)]);
  await local('evm_mine');
  const rpc = (method, params) => {
    if (method === 'eth_usingBigBlocks') return Promise.resolve(true);
    if (method === 'eth_bigBlockGasPrice') return local('eth_gasPrice');
    assert.match(method, /^eth_(get[A-Za-z]+|call|chainId|blockNumber|estimateGas|gasPrice)$/);
    return local(method, params);
  };
  const plan = await prepare({ chainId: 999, nonce, deployer, admin: deployer }, artifacts);
  const hashes = [];
  const state = () => ({ deployer, nonce, hashes: [...hashes] });
  await assert.rejects(review(rpc, { ...state(), nonce: nonce + 1 }));
  const pending = (method, params) => method === 'eth_getTransactionCount' && params[1] === 'pending'
    ? Promise.resolve(toQuantity(nonce + 1)) : rpc(method, params);
  await assert.rejects(review(pending, state()), /Deployer nonce changed/);
  const mode = value => (method, params) => method === 'eth_usingBigBlocks' ? Promise.resolve(value) : rpc(method,params);
  const disabled = await review(mode(false),state());
  assert.equal(disabled.needsBigBlocks,true);
  assert.equal(disabled.request,null);
  await assert.rejects(review(mode('false'),state()));
  for (let i = 0; i < 5; i++) {
    const result = await review(rpc, i === 0 ? { ...state(), nonce: null } : state());
    assert.equal(result.nonce, nonce);
    assert.equal(result.step, i);
    assert.deepEqual(result.binding, plan.binding);
    assert.equal(result.verified, null);
    const tx = result.request;
    assert.equal(getAddress(tx.from), deployer);
    assert.equal(tx.nonce, toQuantity(nonce + i));
    assert.equal(tx.value, '0x0');
    assert(BigInt(tx.gas) > 0n);
    assert(BigInt(tx.maxFeePerGas) > 0n);
    assert.equal(tx.chainId, '0x3e7');
    assert.equal(result.dataHash, keccak256(tx.data));
    assert.equal(result.name, plan.deployments[i]?.name ?? 'connect');
    assert.equal(result.address, plan.deployments[i]?.address ?? plan.binding.factory);
    if (i < 4) {
      assert.equal(tx.to, undefined);
      assert.equal(keccak256(tx.data), plan.deployments[i].initHash);
    } else {
      assert.equal(getAddress(tx.to), plan.binding.factory);
      assert.equal(tx.data, plan.adminCall.data);
    }
    const hash = await local('eth_sendTransaction', [tx]);
    assert.match(hash, /^0x[0-9a-f]{64}$/);
    hashes.push(hash);
    let receipt;
    for (let attempt = 0; attempt < 120 && !receipt; attempt++) {
      receipt = await local('eth_getTransactionReceipt', [hash]);
      if (!receipt) await delay(30);
    }
    assert(receipt, 'No local receipt for ' + result.name);
    assert.equal(receipt.status, '0x1');
    if (i < 4) assert.equal(getAddress(receipt.contractAddress), plan.deployments[i].address);
    else assert.equal(receipt.contractAddress, null);
    if (i === 0 || i === 4) {
      const failed = (method, params) => method === 'eth_getTransactionReceipt' && params[0] === hash
        ? Promise.resolve({ ...receipt, status: '0x0' }) : rpc(method, params);
      await assert.rejects(review(failed, state()));
    }
    if (i === 1) {
      await assert.rejects(review(rpc, { ...state(), hashes: hashes.toReversed() }));
      await assert.rejects(review(rpc, { ...state(), hashes: [hash, hash] }));
    }
  }
  const complete = await review(rpc, state());
  assert.equal(complete.step, 5);
  assert.equal(complete.request, null);
  const { mainnet, ...templates } = complete.verified;
  assert.deepEqual(templates, pins);
  assert.equal(mainnet.chainId, 999);
  assert.equal(mainnet.factory, plan.binding.factory);
  assert.equal(Object.keys(mainnet.runtime).length, 6);
  for (const address of Object.values(plan.binding))
    assert.equal(mainnet.runtime[address.toLowerCase()], sha256(await local('eth_getCode', [address, 'latest'])));

  await t.test('local direct signer handles Big Blocks, fee limit, lost RPC reply and safe resume', async () => {
    const dummy = Wallet.createRandom();
    const template = readFileSync('.env.example','utf8');
    const {signer,budget} = await configuration(template.replace('PRIVATE_KEY=','PRIVATE_KEY='+dummy.privateKey.slice(2)));
    assert.equal(signer.address,dummy.address);
    const record = {release:checkRelease(),deployer:dummy.address,nonce:0,hashes:[],ceilings:[],originalBigBlocks:false};
    await local('anvil_setBalance',[dummy.address,toQuantity(10n**18n)]);
    await local('anvil_setNextBlockBaseFeePerGas',[toQuantity(100000000n)]);
    await local('evm_mine');
    const expected = await prepare({chainId:999,deployer:dummy.address,admin:dummy.address,nonce:0},artifacts);
    const modes = [], sent = [];
    let saved;
    const capture = value => {
      saved=structuredClone(value);
      assert(!JSON.stringify(saved).includes(dummy.privateKey.slice(2)));
    };
    const io = {
      rpc:(method,params) => method==='eth_usingBigBlocks' ? Promise.resolve(modes.at(-1)??false) :
        method==='eth_bigBlockGasPrice' ? Promise.resolve(toQuantity(100000000n)) : rpc(method,params),
      exchange:async body => {
        const flag = body.action.usingBigBlocks;
        assert.deepEqual(body,preferenceBody(flag,body.nonce,dummy.address,Signature.from(body.signature).serialized));
        modes.push(flag);
        return {status:'ok'};
      },
      send:async raw => {
        const signed = Transaction.from(raw);
        const i = sent.length;
        assert.equal(signed.hash,saved.hashes.at(-1));
        assert.equal(signed.from,dummy.address);
        assert.equal(signed.nonce,i);
        assert.equal(signed.chainId,999n);
        assert.equal(signed.value,0n);
        assert.equal(signed.to,i===4 ? expected.binding.factory : null);
        assert.equal(signed.data,i===4 ? expected.adminCall.data : expected.deployments[i].request.data);
        const hash=await local('eth_sendRawTransaction',[raw]);
        sent.push(hash);
        if (i===0) throw Error('test lost reply');
        return hash;
      },
    };
    const run = (r,cap=budget) => executePlan(io,signer,r,cap,capture,()=>{});
    await assert.rejects(run({...record,deployer},10n**18n));
    assert.deepEqual(modes,[]);
    await assert.rejects(run(record,1n),/cap/);
    assert.deepEqual(modes,[]);
    assert.deepEqual(sent,[]);
    await assert.rejects(run(record),/test lost reply/);
    assert.deepEqual(saved.hashes,sent);
    const result=await run(structuredClone(saved));
    assert.equal(sent.length,5);
    assert.deepEqual(saved.hashes,sent);
    assert(saved.ceilings.reduce((a,b)=>a+BigInt(b),0n)<=budget);
    assert.equal(result.mainnet.factory,expected.binding.factory);
    assert.equal(Object.keys(result.mainnet.runtime).length,6);
    const receipts=await Promise.all(sent.map(h=>local('eth_getTransactionReceipt',[h])));
    const gas=receipts.reduce((n,r)=>n+BigInt(r.gasUsed),0n);
    const gasCap=(await Promise.all(sent.map(h=>local('eth_getTransactionByHash',[h]))))
      .reduce((n,r)=>n+BigInt(r.gas),0n);
    t.diagnostic('Isolated V1 deployment gas used '+gas+', requested limits '+gasCap);
    assert.deepEqual(modes,[true,false]);
    await run(structuredClone(saved));
    assert.deepEqual(modes,[true,false]);
    assert.equal(sent.length,5);
  });
});

test('local configuration is inert when blank, rejects wrong roles and never reports private inputs', async () => {
  const template=readFileSync('.env.example','utf8');
  const config=await configuration(template);
  assert.equal(config.signer,undefined);
  assert.equal(config.deployer,undefined);
  const dummy=Wallet.createRandom();
  const single=await configuration('PRIVATE_KEY='+dummy.privateKey);
  assert.equal(single.deployer,dummy.address);
  assert.equal(single.budget,10n**16n);
  const lines='CHAIN_ID=999\nPRIVATE_KEY='+dummy.privateKey;
  assert.equal((await configuration(lines+'\nMAX_TOTAL_FEE_HYPE=0.01')).budget,10n**16n);
  for (const text of ['CHAIN_ID=998',lines+'\nKEYSTORE_FILE=test.json',lines+'\nMAX_TOTAL_FEE_HYPE=0',
    lines+'\nDEPLOYER_ADDRESS=0x'+'2'.repeat(40),lines+'invalid','CHAIN_ID=999\nPRIVATE_KEY=0x'+'0'.repeat(64)]) {
    await assert.rejects(configuration(text),e=>!e.message.includes(dummy.privateKey.slice(2)));
  }
});

test('total gas guard runs before enabling big blocks',async () => {
  const rpc=async method=>method==='eth_bigBlockGasPrice' ? '100000000' : '10000000000000000';
  assert.equal(await checkGas(rpc,'test',10n**16n),3250000000000000n);
  await assert.rejects(checkGas(rpc,'test',10n**15n),/cap/);
  await assert.rejects(checkGas(async ()=>1,'test',10n**16n),/Insufficient/);
});

test('big block restoration does not require gas funds but blocks unconfirmed transactions', async () => {
  const hash='0x'+'a'.repeat(64);
  const deployer='0x'+'2'.repeat(40);
  const record={deployer,release:checkRelease(),originalBigBlocks:false,hashes:[hash]};
  const rpc=(receipt=true,pending='0x1') => async (method,params) => {
    if(method==='eth_chainId')return '0x3e7';
    if(method==='eth_getTransactionReceipt')return receipt ? {from:deployer,status:'0x0',transactionHash:hash} : null;
    assert.equal(method,'eth_getTransactionCount');
    return params[1]==='pending'?pending:'0x1';
  };
  await checkRestore(rpc(),record,deployer);
  await assert.rejects(checkRestore(rpc(false),record,deployer),/Unconfirmed/);
  await assert.rejects(checkRestore(rpc(true,'0x2'),record,deployer),/Pending/);
  await assert.rejects(checkRestore(rpc(),{...record,originalBigBlocks:true},deployer),/restore/);
});
