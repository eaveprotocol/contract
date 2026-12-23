// Packaging invariants only. No remote calls, signer or live chain access.
import {strict as assert} from 'node:assert';
import {getAddress,Interface,toBeHex,zeroPadValue,keccak256} from 'ethers';
import {plan,verify,releaseRpc} from '../scripts/v1-deployment.mjs';
import {candidatePlan} from '../scripts/v1-plans.mjs';
import base from '../dist/candidate/contracts.json' with {type:'json'};
import margin from '../dist/candidate/margin.json' with {type:'json'};
import wallet from '../dist/v1/wallet.json' with {type:'json'};

const address=n=>getAddress(toBeHex(n+100000,20));
const [administrator,treasury,reader,proxy,spot,market,hedge,perp,f1,f2,impl]=Array.from({length:11},(_,i)=>address(i));
const hash=toBeHex(300,32);
const locations={reader,wallet:proxy,spot,hedge,perp};
const transactions=Object.fromEntries(Object.keys(locations).map((key,i)=>[key,toBeHex(i+1,32)]));
const input={administrator,treasury,chainId:998,transactions};
const init=await plan(input,reader);
const spotAbi=new Interface(base.EavefiSpotFactory.abi);
assert.equal(spotAbi.hasFunction('releaseShare'),false);
assert.equal(spotAbi.hasEvent('ReleasedByRecipient'),false);
assert(Object.values(init).every(t=>t.chainId===998 && t.size<=49152 && t.value==='0x0'));
assert.equal(keccak256(base.HyperEVMRead.runtime),'0xf6d7ba91fe13f62e9780ad299710527312fd49f8f11ce8f4b912ab5506bbd37a');
const runtime=wallet.EavefiCoreWalletFactory;
const bytes=Buffer.from(runtime.runtime.slice(2),'hex');
for(const {start} of Object.values(runtime.immutableReferences).flat()) bytes.set(Buffer.from(impl.slice(2),'hex'),start+12);
const code={[reader]:base.HyperEVMRead.runtime,[proxy]:wallet.EavefiCoreWalletFactoryProxy.runtime,
  [impl]:'0x'+bytes.toString('hex'),[spot]:base.EavefiSpotFactory.runtime,[hedge]:margin.EavefiCoreHedgeV1.runtime,[perp]:margin.EavefiPerpV1.runtime};
const methods={
  [proxy]:[runtime,{owner:administrator}],
  [spot]:[base.EavefiSpotFactory,{deploymentBlock:42,market,book:[99n,100n]}],
  [market]:[base.EavefiSpotMarket,{owner:administrator,treasury}]
};
for(const [to,factory,artifact] of [[hedge,f1,margin.EavefiCoreHedgeV1],[perp,f2,margin.EavefiPerpV1]]){
  methods[to]=[artifact,{boundary:factory,reader,feeToken:'0x2B3370eE501B4a559b57D449569354196457D8Ab'}];
  methods[factory]=[margin.EavefiHedgeFactoryV1,{sequence:to,deploymentBlock:42,owner:administrator,treasury}];
}
async function rpc(method,[arg]){
  const key=Object.keys(transactions).find(k=>transactions[k]===arg);
  switch(method){
    case 'eth_chainId':return '0x3e6';
    case 'eth_getBlockByNumber':return {number:'0x2a',hash};
    case 'eth_getCode':return code[arg];
    case 'eth_getStorageAt':return zeroPadValue(impl,32);
    case 'eth_getTransactionByHash':return {hash:arg,to:null,input:init[key].data,blockHash:hash,blockNumber:'0x2a',value:'0x0'};
    case 'eth_getTransactionReceipt':return {transactionHash:arg,contractAddress:locations[key],blockHash:hash,blockNumber:'0x2a',status:'0x1'};
    case 'eth_call':{
      const [{abi},fields]=methods[arg.to];
      const i=new Interface(abi);
      const name=i.getFunction(arg.data).name;
      const v=fields[name];
      return i.encodeFunctionResult(name,Array.isArray(v)?v:[v]);
    }
    default:throw Error(method);
  }
}
const release=await verify(input,rpc);
const defaults={administrator,deployer:treasury,chainId:998,transactions};
const fromDeployer=await plan(defaults,reader);
for(const key of Object.keys(init)){
  assert.equal(fromDeployer[key].data,init[key].data);
  assert.equal(fromDeployer[key].from,treasury);
}
const signedBy=from=>async (method,args)=>{
  const result=await rpc(method,args);
  return ['eth_getTransactionByHash','eth_getTransactionReceipt'].includes(method)?{...result,from}:result;
};
assert.deepEqual(await verify(defaults,signedBy(treasury)),release);
await assert.rejects(verify(defaults,signedBy(administrator)),/Wrong deployer/);
await assert.rejects(plan({...defaults,treasury:''},reader));
await assert.rejects(plan({chainId:998,administrator},reader),/direct deployer/);
assert.equal((await plan({...input,deployer:administrator},reader)).spot.data,init.spot.data);
assert.equal(release.hedge.factory,f1);
assert.equal(release.perp.factory,f2);
assert.equal(release.spot.fromBlock,42);
assert.equal(release.wallet,proxy);
await assert.rejects(verify({...input,chainId:999},rpc));
methods[market][1].treasury=administrator;
await assert.rejects(verify(input,rpc));
const at=1800000000;
const strategy={owner:address(50),hedges:[address(51)],nonce:'25',at,
  plan:{version:2,expiry:at+3600,network:'testnet',blocks:[
    {kind:'if',asset:'HYPE',field:'mark',op:'ge',value:'50'},
    {kind:'then',asset:'HYPE',leverage:10,ratio:25,limits:{maxSize:'1',floor:'48',maxUsd:'60',slippage:'0.5',budgetUsd:'7'}}
  ]}};
const policy=candidatePlan(strategy,release,'hedge',at);
assert.equal(policy.domain.verifyingContract,hedge);
assert.throws(()=>candidatePlan({...strategy,engine:perp},release,'hedge',at));
const main={...input,chainId:999};
const data=await plan(main,reader);
assert.notEqual(data.spot.data,init.spot.data);
assert.notEqual(data.perp.data,init.perp.data);
assert.throws(()=>candidatePlan(strategy,{...release,chainId:999},'hedge',at));
strategy.plan.network='mainnet';
const mainPolicy=candidatePlan(strategy,{...release,chainId:999},'hedge',at);
assert.equal(mainPolicy.domain.chainId,999);
assert.notEqual(policy.id,mainPolicy.id);
console.log('Release packaging, constructor arguments, receipt bindings, EIP-712 chain separation passed.');

const liveFetch=globalThis.fetch;
try {
  const messages=[];
  let retries=0;
  globalThis.fetch=async (_url,{body})=>{
    messages.push(body);
    if(messages.length===1) return new Response(null,{status:429});
    if(messages.length===2) return Response.json({error:{code:-32005,message:'rate limited'}});
    if(messages.length===3) return Response.json({id:1,result:'0x1234'});
    return Response.json({id:1,error:{code:-32602,message:'invalid params'}});
  };
  const readOnly=releaseRpc(998,async()=>{retries++});
  assert.equal(await readOnly('eth_getCode',[reader,'0x10']),'0x1234');
  assert.equal(new Set(messages).size,1);
  assert.equal(retries,2);
  await assert.rejects(readOnly('eth_call',[{},'latest']),/eth_call failed/);
  await assert.rejects(readOnly('eth_sendRawTransaction',[]));
  assert.equal(messages.length,4);
} finally {
  globalThis.fetch=liveFetch;
}

const {portfolioRpc,testnetRpc}=await import('../scripts/v1-rpc.mjs');
try {
  const sent=[];
  globalThis.fetch=async (_url,{body})=>{
    sent.push(body);
    const result=({id})=>sent.length%2===1 ?
      {id,jsonrpc:'2.0',error:{code:-32603,message:'invalid block height: 123'}} :
      {id,jsonrpc:'2.0',result:'0x1234'};
    const request=JSON.parse(body);
    return Response.json(Array.isArray(request)?request.map(result):result(request));
  };
  for(const query of [testnetRpc,portfolioRpc()]) {
    assert.equal(await query('eth_getCode',[reader,'0x7b']),'0x1234');
    assert.equal(sent.at(-2),sent.at(-1));
    await assert.rejects(query('eth_sendRawTransaction',[]));
  }
  assert.equal(sent.length,4);
} finally {
  globalThis.fetch=liveFetch;
}
