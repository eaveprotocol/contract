// Use the published three-stage 998 deployment. Only eth_call and public RPC reads.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {Interface} from 'ethers';
import {positions,preparePosition} from '../scripts/v1-positions.mjs';
import {amend,readStrategy,inspectStage} from '../scripts/v1-amendments.mjs';
import {snapshot} from '../scripts/v1-rpc.mjs';

const releases=JSON.parse(fs.readFileSync('dist/v1/hedges.json'));
const contracts=JSON.parse(fs.readFileSync('dist/contracts.json'));
const engine=new Interface(contracts.EavefiCoreHedgeV1.abi);
const wallet=new Interface(contracts.EavefiHedgeWalletV1.abi);
const owner='0x8AA81CCa514caAF9aC9167683d0218A11439fd52';
const factory='0xFE758C1699D56a4536a24e1A16ca551e50afA1B2';
const input={releases,owner,factory,index:1};
const page=await positions(input);
const [w]=page.wallets;
assert.equal(w.address,'0xd508Ec2F1b321ff2756ac7A5F3Fb20333901D190');
const policy=await readStrategy(page,w);
const original=policy.message.stages[0];
const inspections=await Promise.all(policy.message.stages.map(stage=>inspectStage(page,stage)));
assert(inspections.every(row=>row.sequence>0n && row.checks.every(c=>typeof c.met==='boolean')));
console.log('Live stage checks',inspections.map(row=>row.checks.length));
assert.equal(original.actions[0].hedge,w.address);
assert.equal(policy.message.stages.length,3);
const changes={...original.actions[0],expiry:page.time+3600,
  conditions:original.conditions.map(c=>({...c,value:c.value+100000000n}))};
assert.equal(page.active.editable,false);
assert.throws(()=>amend(page,w,policy,changes));
// Preview an otherwise identical unexpired plan just for the engine's public
// digest view. Never prepare a signature or execute the expired strategy.
const draft=amend({...page,active:{...page.active,editable:true}},w,policy,changes);
assert.deepEqual(draft.message.stages.slice(1),policy.message.stages.slice(1));
assert.equal(draft.message.stages[0].actions[0].hedge,w.address);
const head=await snapshot(owner);
const [digest]=await head.read(page.engine,engine,'digest',[draft.message]);
assert.equal(digest,draft.nextId);
assert.notEqual(digest,policy.id);
const action={method:'withdrawUSDC',wallet:w.address,short:w.short,revision:w.revision,closeCount:w.closeCount,
  amount:1000000n,fromSpot:false,nextId:w.nextId,strategyId:w.strategy.id,strategyState:w.strategy.state};
const tx=await preparePosition(input,action);
assert.equal(tx.to,w.address);
assert.equal(tx.from,owner);
assert.deepEqual(Array.from(wallet.decodeFunctionData('withdrawUSDC',tx.data)),[false,action.amount,w.nextId]);
await assert.rejects(preparePosition(input,{...action,nextId:w.nextId-1n}),/contract version/);
await assert.rejects(preparePosition({...input,index:2},action),/contract version/);
console.log({chain:998,block:head.block,policyBlock:policy.block,digestVerified:true,withdrawalSimulated:true,broadcast:false});
