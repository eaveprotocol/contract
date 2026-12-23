// Test the live 998 bytecode with synthetic pending orders, terminal results
// and ERC-20 balances. State overrides exist only during each eth_call.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {concat, Interface, keccak256, toBeHex} from 'ethers';
import solc from 'solc';
import {releaseRpc} from '../scripts/v1-deployment.mjs';
import evidence from '../releases/v1-998-evidence.json' with {type:'json'};
const {deployment}=evidence;
const read=f=>readFileSync(f,'utf8');
const probe='tests/MarginPayout.sol';
const hedge='contracts/v1/EavefiCoreHedgeV1.sol';
const perp='contracts/v1/EavefiPerpV1.sol';
const output=JSON.parse(solc.compile(JSON.stringify({
  language:'Solidity',
  sources:Object.fromEntries([probe,hedge,perp].map(f=>[f,{content:read(f)}])),
  settings:{optimizer:{enabled:true,runs:1},viaIR:true,outputSelection:{
    [probe]:{PayoutProbe:['abi','evm.deployedBytecode.object']},
    [hedge]:{EavefiCoreHedgeV1:['storageLayout']},[perp]:{EavefiPerpV1:['storageLayout']}
  }}
}),{import:f=>({contents:read(f.startsWith('@')?'node_modules/'+f:f)})}));
for(const err of output.errors??[])if(err.severity==='error')throw Error(err.formattedMessage);
const fixture=output.contracts[probe].PayoutProbe;
const abi=new Interface(fixture.abi);
const mock={code:'0x'+fixture.evm.deployedBytecode.object,state:{}};
const word=x=>toBeHex(x,32);
const actors=[0xe021,0xe022,0xe023].map(x=>toBeHex(x,20));
const rpc=releaseRpc(998);
assert.equal(deployment.chainId,998);
assert.equal(await rpc('eth_chainId',[]),'0x3e6');
for (const [kind,name,source] of [['hedge','EavefiCoreHedgeV1',hedge],['perp','EavefiPerpV1',perp]]) {
  const {storage,types}=output.contracts[source][name].storageLayout;
  const {engine,factory}=deployment[kind];
  const state={};
  function set(field,key,value) {
    const item=storage.find(v=>v.label===field);
    const base=keccak256(concat([word(key),word(item.slot)]));
    if(typeof value!=='object') { state[base]=word(value); return base; }
    const struct=types[types[item.type].value];
    for(const [label,n] of Object.entries(value)) {
      const {slot,offset}=struct.members.find(v=>v.label===label);
      const k=word(BigInt(base)+BigInt(slot));
      state[k]=word(BigInt(state[k]??0) | (BigInt(n)<<BigInt(offset*8)));
    }
  }
  set('progress',9,{state:2,owner:actors[2],source:actors[2]});
  set('pending',9,7);
  set('receipts',7,{strategy:9,size:30_000_000,price:kind==='perp'?100e8:80e8,maxUsd:30e8,asset:2});
  if(kind==='perp')set('isBuy',7,1);
  set('intentTrigger',7,actors[1]);
  set('intentTreasury',7,actors[0]);
  set('reservedRoyalty',7,15000);
  state[keccak256(set('counts',9,1))]=word(1);
  const overrides={
    [engine]:{state},[factory]:mock,
    '0x2B3370eE501B4a559b57D449569354196457D8Ab':mock,
    ...Object.fromEntries(actors.map(a=>[a,mock]))
  };
  const cases=[[30_000_000,27e8,3],[12_000_000,11e8,4],[0,0,5]];
  if(kind==='hedge')cases.push([30_000_000,33e8,8]);
  for (const [size,usd,status] of cases) {
    const data=abi.encodeFunctionData('run',[engine,size,usd,status]);
    const result=await rpc('eth_call',[{to:actors[0],data},'latest',overrides]);
    assert.equal(abi.decodeFunctionResult('run',result)[0],true);
    console.log('998 payout simulation',kind,'size',size,'notional',usd,'state',status);
  }
}
