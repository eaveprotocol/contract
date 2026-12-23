// Read-only regression against the two signed 998 entries. No wallet access.
// After cancellation, check the receipts and signed policy on the deployed engine.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Interface, TypedDataEncoder, verifyTypedData } from 'ethers';
import { testnetRpc as rpc } from '../scripts/v1-rpc.mjs';
import { perpTypes, perpMessage, perpWire } from '../lib/policy.mjs';
import { perpPlan, hedgePlan } from '../scripts/v1-hedge.mjs';

const engine = '0xfaE109F33afec786Ed1b54C3dE8e6b8C48117Df6';
const owner = '0x8AA81CCa514caAF9aC9167683d0218A11439fd52';
const wallet = '0x30C6139ECe094C8f560C0F2A420fC07218Fdf4B1';
const artifacts = JSON.parse(readFileSync('dist/contracts.json'));
const api = new Interface(artifacts.EavefiPerpV1.abi);
const domain = { name:'Eave Sequence', version:'3', chainId:998, verifyingContract:engine };
const dataFor = (fn,args) => ({from:owner,to:engine,data:api.encodeFunctionData(fn,args)});
const digest = wire => rpc('eth_call',[dataFor('digest',[wire]),'latest']);
assert.equal(await rpc('eth_chainId',[]),'0x3e6');

const samples = [
  ['long','0xd1956aada313eb9f21dc716e127c438985e2934976b80db65da6bb0cba3084c5'],
  ['short','0x1821e812916837060b0bfde77299565128b5eb7d75ef22ae7d5f498e476dd706'],
];
let previous;
for (const [side,hash] of samples) {
  const tx = await rpc('eth_getTransactionByHash',[hash]);
  assert.equal(tx.to.toLowerCase(),engine.toLowerCase());
  const receipt = await rpc('eth_getTransactionReceipt',[hash]);
  assert.equal(receipt.status,'0x1');
  const args = api.decodeFunctionData(previous?'updateStrategy':'register',tx.input);
  if (previous) assert.equal(args[0],previous);
  const raw = args.at(-2);
  const wire = {...raw.toObject(),stages:raw.stages.map(stage=>({
    conditions:stage.conditions.map(condition=>condition.toObject()),
    actions:stage.actions.map(action=>action.toObject()),
  }))};
  const message = perpMessage(wire);
  const id = TypedDataEncoder.hash(domain,perpTypes,message);
  assert.equal(verifyTypedData(domain,perpTypes,message,args.at(-1)),owner);
  assert.equal(message.initialTrigger,owner);
  assert.equal(message.stages[0].actions[0].hedge,wallet);
  assert.equal(message.stages[0].actions[0].isBuy,side==='long');
  assert(receipt.logs.some(log=>log.address.toLowerCase()===engine.toLowerCase() &&
    log.topics[0]===api.getEvent('StrategyRegistered').topicHash && log.topics[1]===id));
  assert.equal(await digest(perpWire(message)),id);
  const reversed = structuredClone(message);
  reversed.stages[0].actions[0].isBuy = side!=='long';
  assert.notEqual(await digest(perpWire(reversed)),id);
  // Check the CLI's explicit action schema against the deployed digest.
  const at = Number(message.expiry)-1800;
  const spec = {engine,owner,initialTrigger:owner,hedges:[wallet],at,nonce:String(message.nonce),
    plan:{version:2,network:'testnet',expiry:at+1800,blocks:[
      {kind:'if',asset:'HYPE',field:'mark',op:'ge',value:'1'},
      {kind:'and',asset:'HYPE',field:'bid',op:'ge',value:'1'},
      {kind:'then',asset:'HYPE',side,leverage:10,
        limits:{size:'0.25',limitPrice:side==='long'?'100':'40',maxUsd:'30',slippage:'0.3',budgetUsd:'3.02'}},
    ]}};
  assert.equal(perpPlan(spec,at).id,id);
  assert.equal(perpPlan(spec,at).totalFeeLimitE6,15000n);
  assert.throws(()=>hedgePlan(spec,at));
  for (const invalid of ['buy','spot','',null,1]) {
    spec.plan.blocks.at(-1).side = invalid;
    assert.throws(()=>perpPlan(spec,at));
  }
  previous = id;
  console.log({side,hash,id,signatureVerified:true});
  const intent = await rpc('eth_call',[dataFor('orderIntent',[id,0,0]),'latest']);
  const [policy] = api.decodeFunctionResult('progress',await rpc('eth_call',[dataFor('progress',[id]),'latest']));
  assert.equal(policy,6n); // replaced or cancelled
  const [submitted] = api.decodeFunctionResult('receipts',await rpc('eth_call',[dataFor('receipts',[intent]),'latest']));
  assert.equal(BigInt(submitted),0n);
}
