// V1 local signer. Never import this entry point from the web server.
import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, lstatSync,
  openSync, closeSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { Wallet, Transaction, getAddress, keccak256, formatEther, parseEther, sha256 } from 'ethers';
import { readRpc, review } from './unified-sign.mjs';
import { blockPreference, preferenceBody } from './sign/block-mode.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dataDir = join(root,'data');
const release = '0x10c585f1a0cf7d40c30471f6220b1d610f1918e12b37171a918e18a8bd706d94';
const defaultBudget = '0.01';
// Rounded above the combined gas limits in the offline five-transaction rehearsal.
const initialGasEstimate = 26_000_000n;
class Stop extends Error {}
function need(value, message) { if (!value) throw new Stop(message); }
function feeLimit(text) {
  need(/^(0|[1-9]\d{0,8})(\.\d{1,18})?$/.test(text) && parseEther(text)>0n,
    'Enter a positive total gas fee cap in HYPE.');
  return parseEther(text);
}
async function prompt(question, hidden = false) {
  need(process.stdin.isTTY && process.stdout.isTTY, 'Confirmation requires an interactive terminal.');
  const output = hidden ? new Writable({write(chunk,enc,done){done();}}) : process.stdout;
  if (hidden) process.stdout.write(question);
  const rl = createInterface({input:process.stdin,output,terminal:true,historySize:0});
  try { return await rl.question(hidden ? '' : question); }
  finally { rl.close(); if (hidden) process.stdout.write('\n'); }
}

// No shell evaluation, process.env modification, arbitrary RPC URLs or environment-based broadcast switch.
export async function configuration(text, password = prompt) {
  try {
    const values = parseEnv(text.replace(/^\uFEFF/,''));
    const {PRIVATE_KEY:key, KEYSTORE_FILE:file, DEPLOYER_ADDRESS:address,
      MAX_TOTAL_FEE_HYPE:limit, CHAIN_ID:chain} = values;
    need(chain === undefined || chain === '999','CHAIN_ID must be 999.');
    need(!key || !file,'Set only one of PRIVATE_KEY and KEYSTORE_FILE.');
    const budget = feeLimit(limit || defaultBudget);
    let signer;
    if (file) {
      need(/^[a-z0-9_-][a-z0-9_.-]{0,100}\.json$/i.test(file),'Enter only the keystore JSON filename under data.');
      const path = join(dataDir,file);
      const info = lstatSync(path);
      need(info.isFile() && !lstatSync(dataDir).isSymbolicLink() && info.size < 65536, 'Check the keystore file.');
      const json = readFileSync(path,'utf8');
      signer = await Wallet.fromEncryptedJson(json,await password('Keystore password (hidden)  ',true));
    } else if (key) {
      need(/^(?:0x)?[0-9a-fA-F]{64}$/.test(key),'Invalid PRIVATE_KEY format. Input hidden.');
      signer = new Wallet(key.startsWith('0x') ? key : '0x'+key);
    }
    const deployer = address ? getAddress(address) : signer?.address;
    need(!signer || signer.address === deployer,'Key differs from DEPLOYER_ADDRESS.');
    return {signer,deployer,budget};
  } catch (error) {
    if (error instanceof Stop) throw error;
    throw new Stop('Cannot read wallet settings. Check address, key or keystore password.');
  }
}

async function post(url,body) {
  const response = await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(body),redirect:'error',credentials:'omit',signal:AbortSignal.timeout(20000)});
  need(response.ok,'Official API response unverified. Check records.');
  return response.json();
}
const mainnet = {
  rpc:readRpc,
  exchange:body => post('https://api.hyperliquid.xyz/exchange',body),
  send:async raw => {
    const reply = await post('https://rpc.hyperliquid.xyz/evm',
      {jsonrpc:'2.0',id:1,method:'eth_sendRawTransaction',params:[raw]});
    need(reply.jsonrpc==='2.0' && reply.id===1 && !reply.error,'Deployment response unknown. Check the hash.');
    return reply.result;
  },
};

export async function setBlockMode(io,signer,enabled) {
  const {rpc} = io;
  const address = signer.address;
  const current = await rpc('eth_usingBigBlocks',[address]);
  assert.equal(typeof current,'boolean');
  if (current === enabled) return;
  assert.equal(await rpc('eth_chainId',[]),'0x3e7');
  const {nonce,typed} = blockPreference(enabled,Date.now());
  const signature = await signer.signTypedData(typed.domain,{Agent:typed.types.Agent},typed.message);
  const body = preferenceBody(enabled,nonce,address,signature);
  const reply = await io.exchange(body);
  need(reply?.status === 'ok','HyperCore rejected settings. Check account activation.');
  for (let i=0;i<20;i++) {
    if (await rpc('eth_usingBigBlocks',[address]) === enabled) return;
    await sleep(1500);
  }
  throw new Stop('Large blocks unverified. Check status before signing again.');
}

function input(record) {
  return {deployer:record.deployer,nonce:record.nonce,hashes:record.hashes};
}
// An exhausted gas balance or failed, mined deployment must not trap the user in big blocks.
// Do not switch queues with an unresolved send or a pending transaction.
export async function checkRestore(rpc,record,address) {
  need(record?.originalBigBlocks===false && record.release===release && record.deployer===address,
    'No large block record to restore for this wallet.');
  assert.equal(await rpc('eth_chainId',[]),'0x3e7');
  assert(Array.isArray(record.hashes) && record.hashes.length<=5);
  for (const hash of record.hashes) {
    assert(/^0x[0-9a-f]{64}$/.test(hash));
    const receipt=await rpc('eth_getTransactionReceipt',[hash]);
    need(receipt && receipt.transactionHash===hash && getAddress(receipt.from)===address &&
      ['0x0','0x1'].includes(receipt.status),'Unconfirmed transaction. Settings unchanged.');
  }
  const latest = await rpc('eth_getTransactionCount',[address,'latest']);
  need(BigInt(latest)===BigInt(await rpc('eth_getTransactionCount',[address,'pending'])),
    'Pending transaction. Verify before restoring.');
}
async function waitForReceipt(rpc,hash) {
  for(let i=0;i<120;i++){
    const receipt = await rpc('eth_getTransactionReceipt',[hash]);
    if (receipt) {
      need(receipt.transactionHash===hash && receipt.status==='0x1','Transaction failed or receipt mismatch. Deployment stopped.');
      return;
    }
    await sleep(3000);
  }
  throw new Stop('No receipt yet. No automatic retry.');
}

export async function checkGas(rpc,address,budget) {
  const price = BigInt(await rpc('eth_bigBlockGasPrice',[]));
  const required = initialGasEstimate*((price*125n+99n)/100n);
  need(price>0n && required<=budget,'Estimated gas exceeds cap. Settings and submission halted.');
  need(BigInt(await rpc('eth_getBalance',[address,'latest']))>=required,
    'Insufficient deployment gas. Estimated amount '+formatEther(required)+' HYPE');
  return required;
}

// Record the signed transaction hash before sending. A lost RPC response must never cause a duplicate.
export async function executePlan(io, signer, record, budget, save, log = console.log) {
  const {rpc}=io;
  assert.equal(record.deployer,signer.address);
  assert.equal(record.release,release);
  assert.equal(typeof record.originalBigBlocks,'boolean');
  assert.equal(record.hashes.length,record.ceilings.length);
  assert(Number.isSafeInteger(record.nonce) && record.nonce>=0);
  let reserved = record.ceilings.reduce((n,x) => {
    assert(/^[1-9]\d*$/.test(x));
    return n+BigInt(x);
  },0n);
  assert(typeof budget === 'bigint' && budget>0n && reserved<=budget);
  if (record.hashes.length) await waitForReceipt(rpc,record.hashes.at(-1));
  let result = await review(rpc,input(record));
  if (record.hashes.length===0) await checkGas(rpc,signer.address,budget);
  if (result.needsBigBlocks) {
    const count = await rpc('eth_getTransactionCount',[record.deployer,'pending']);
    assert.equal(BigInt(count),BigInt(record.nonce+record.hashes.length));
    log('Enable large blocks');
    await setBlockMode(io,signer,true);
    result = await review(rpc,input(record));
  }
  while (!result.verified) {
    const step = record.hashes.length;
    const tx = result.request;
    need(tx && step<5 && !result.needsBigBlocks,'Recheck large blocks and deployment.');
    assert.equal(result.step,step);
    assert.equal(getAddress(tx.from),signer.address);
    assert.equal(tx.chainId,'0x3e7');
    assert.equal(tx.value,'0x0');
    assert.equal(tx.maxPriorityFeePerGas,'0x0');
    assert.equal(Number(tx.nonce),record.nonce+step);
    assert.equal(keccak256(tx.data),result.dataHash);
    assert.equal(tx.to,step===4 ? result.binding.factory : undefined);
    const ceiling = BigInt(tx.gas)*BigInt(tx.maxFeePerGas);
    need(ceiling>0n && reserved+ceiling<=budget,'Total gas cap exceeded. Signing halted.');
    const unsigned = Transaction.from({type:2,chainId:999,nonce:Number(tx.nonce),to:tx.to ?? null,
      value:0,data:tx.data,gasLimit:tx.gas,maxPriorityFeePerGas:0,maxFeePerGas:tx.maxFeePerGas});
    const raw = await signer.signTransaction(unsigned);
    const signed = Transaction.from(raw);
    assert.equal(signed.from,signer.address);
    assert.equal(signed.unsignedHash,unsigned.unsignedHash);
    assert.equal(await rpc('eth_chainId',[]),'0x3e7');
    assert.equal(BigInt(await rpc('eth_getTransactionCount',[signer.address,'pending'])),BigInt(tx.nonce));
    record.hashes.push(signed.hash);
    record.ceilings.push(String(ceiling));
    reserved+=ceiling;
    await save(record);
    log((step+1)+'/5 '+result.name+'  '+signed.hash);
    need(await io.send(raw)===signed.hash,'Response hash mismatch. Check stored hash first.');
    await waitForReceipt(rpc,signed.hash);
    result = await review(rpc,input(record));
  }
  assert.equal(record.hashes.length,5);
  if (!record.originalBigBlocks) {
    log('Restore original large block setting');
    await setBlockMode(io,signer,false);
  }
  return result.verified;
}

function savePublic(file,value) {
  const next = file+'.'+process.pid+'.tmp';
  writeFileSync(next,JSON.stringify(value,null,2)+'\n',{flag:'wx',flush:true,mode:0o600});
  renameSync(next,file);
}
export function checkRelease() {
  need(sha256(readFileSync(join(root,'dist/unified-999/manifest.json'))) === release,
    'Build differs from reviewed V1 release. Signing halted.');
  return release;
}

async function cli() {
  const args = process.argv.slice(2);
  const mode = args[0] || '--check';
  need(args.length<=1 && ['--check','--deploy-999','--restore-999'].includes(mode),
    'Run v1.cmd [--check / --deploy-999 / --restore-999]. Never enter keys on the command line.');
  checkRelease();
  const path = join(root,'.env');
  need(existsSync(path) && lstatSync(path).isFile() && lstatSync(path).size<=8192,'Check .env in the contract folder.');
  const {signer,deployer,budget} = await configuration(readFileSync(path,'utf8'));
  console.log('V1 · HyperEVM 999 · '+(mode==='--check' ? 'Read only' : 'Mainnet execution'));
  if (!deployer && mode==='--check') {
    console.log('Configuration ready. Missing address or signing key. No queries or signing performed.');
    return;
  }
  need(deployer && (mode==='--check' || signer),'Configure the signing wallet first.');
  console.log('Deployer · Admin · Initial fee recipient  '+deployer);
  need(!existsSync(dataDir) || lstatSync(dataDir).isDirectory(),'Check data directory.');
  const folder = join(dataDir,'v1-999-'+deployer.toLowerCase());
  need(!existsSync(folder) || lstatSync(folder).isDirectory(),'Check deployment record path.');
  const history = join(folder,'record.json');
  const lock = join(folder,'running.lock');
  const pins = join(folder,'verified-pins.json');
  const prior = existsSync(history) ? JSON.parse(readFileSync(history,'utf8')) : null;
  if (prior) {
    need(prior.release===release && prior.deployer===deployer && typeof prior.originalBigBlocks==='boolean',
      'Deployment record and wallet mismatch.');
    console.log('Saved transactions '+prior.hashes.length+'/5  '+history);
    if (prior.hashes.length) console.log('Latest hash  '+prior.hashes.at(-1));
  }
  assert.equal(await readRpc('eth_chainId'),'0x3e7');
  const original = await readRpc('eth_usingBigBlocks',[deployer]);
  assert.equal(typeof original,'boolean');
  console.log('Large blocks '+(original ? 'On' : 'Off')+' · Balance '+formatEther(await readRpc('eth_getBalance',[deployer,'latest']))+' HYPE');
  let plan;
  if (mode==='--restore-999') {
    need(original,'Large blocks already disabled.');
    await checkRestore(readRpc,prior,deployer);
  } else {
    plan = await review(readRpc,prior ? input(prior) : {deployer,nonce:null,hashes:[]});
    const {factory,spot,margin} = plan.binding;
    console.log('Factory  '+factory+'\nSpot  '+spot+'\nMargin  '+margin);
    if (plan.step===0) {
      const estimate = await checkGas(readRpc,deployer,budget);
      console.log('Estimated gas reserve '+formatEther(estimate)+' HYPE · Total cap '+formatEther(budget)+' HYPE');
    }
    if (plan.verified) console.log('Deployment and connections verified');
    else if (plan.needsBigBlocks) console.log('Deployment requires large blocks.');
    else console.log('Next step  '+plan.name+' · Gas cap '+plan.ceiling+' HYPE');
    if (mode==='--check') return;
    if (plan.verified && (prior.originalBigBlocks || !original)) {
      savePublic(pins,plan.verified);
      console.log('Verification file  '+pins);
      return;
    }
  }
  const record = prior ?? {release,deployer,nonce:plan.nonce,hashes:[],ceilings:[],originalBigBlocks:original};
  const closing = mode==='--restore-999' || !!plan.verified;
  if (closing) console.log('Disable large blocks per existing deployment record.');
  else {
    console.log('Remaining mainnet transactions to sign and submit in order · '+(5-plan.step)+'. Module connections are permanent.');
    console.log('Cumulative gas cap '+formatEther(budget)+' HYPE · Value 0 HYPE');
    console.log('Enable large blocks if needed and restore the initial setting after completion.');
  }
  mkdirSync(folder,{recursive:true});
  let handle;
  try { handle=openSync(lock,'wx',0o600); }
  catch { throw new Stop('Active or interrupted deployment found. Duplicate run blocked.'); }
  try {
    const fresh = existsSync(history) ? JSON.parse(readFileSync(history,'utf8')) : null;
    assert.deepEqual(fresh,prior);
    need(await readRpc('eth_usingBigBlocks',[deployer])===original,'Large block status changed. Check again.');
    if (closing) {
      await checkRestore(readRpc,prior,deployer);
      await setBlockMode(mainnet,signer,false);
      if (plan?.verified) savePublic(pins,plan.verified);
      console.log('Large blocks confirmed off');
      return;
    }
    const save = value => savePublic(history,value);
    if (!prior) save(record);
    const verified = await executePlan(mainnet,signer,record,budget,save);
    savePublic(pins,verified);
    console.log('Deployment verified  '+pins);
  } finally {
    closeSync(handle);
    unlinkSync(lock);
  }
}

if (import.meta.main) {
  try { await cli(); }
  catch(error) {
    // No provider payloads, exception stacks, signing keys or raw signatures in the terminal.
    const reason = new Map([
      ['Inactive Core account','Activate HyperCore account first.'],
      ['No deployment gas funds','No HYPE for HyperEVM gas.'],
      ['Deployer nonce changed','Pending transaction or nonce change.'],
      ['Receipt pending. Check later without resending.','Receipt pending. Do not send. Check later.'],
    ]).get(error?.message);
    console.error(error instanceof Stop ? error.message : reason ?? 'Wallet, RPC or deployment verification failed. Check records and large blocks.');
    process.exitCode=1;
  }
}
