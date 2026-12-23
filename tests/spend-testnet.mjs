// Testnet RPC reads, archived receipts and non-persistent eth_call replays only.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AbiCoder, Interface, getAddress, Wallet, parseUnits} from 'ethers';
import solc from 'solc';
import {testnetRpc} from '../scripts/v1-rpc.mjs';
import hashes from './spend-receipts.json' with {type:'json'};

const factory='0x249A2eca20bB963740bD75B7844d56f1f5FA0D88';
const source=file=>readFileSync(file,'utf8');
const artifact=JSON.parse(source('dist/contracts.json')).EavefiSpotSpendV1;
const F=new Interface(artifact.abi);
const coder=AbiCoder.defaultAbiCoder();
async function rpc(method,params) {
  for(const delay of [15000,30000,60000,0]){
    try {return await testnetRpc(method,params);}
    catch(err){
      if(!delay || err.code!=='RPC_LIMIT') throw err;
      await new Promise(resolve=>setTimeout(resolve,delay));
    }
  }
}
assert.equal(await rpc('eth_chainId',[]),'0x3e6');
const deployment=await rpc('eth_getTransactionByHash',[hashes.D]);
assert(deployment.input===artifact.bytecode,'Rebuild or check the chain 998 deployment');
const read=async (name,...args)=>F.decodeFunctionResult(name,await rpc('eth_call',[
  {to:factory,data:F.encodeFunctionData(name,args)},'latest']));
async function receipt(key) {
  const r=await rpc('eth_getTransactionReceipt',[hashes[key]]);
  assert.equal(r.status,'0x1');
  assert.equal(getAddress(r.to),factory);
  return r;
}
function event(r,name) {
  const entry=r.logs.find(l=>getAddress(l.address)===factory && l.topics[0]===F.getEvent(name).topicHash);
  return F.parseLog(entry).args;
}
for(const [side,token,size,usd,protocol,reward] of [
  ['Buy',0n,10000000n,1339900000n,468965n,200985n],
  ['Sell',1105n,12000000n,1080024000n,4200n,1800n],
]){
  const {id,wallet}=event(await receipt(side+'Reg'),'Registered');
  const placed=await receipt(side+'Place');
  const reserved=event(placed,'Reserved');
  const trade=event(placed,'Placed');
  assert.equal(trade.size,size);
  assert.equal(trade.id,id);
  assert.equal(reserved.token,token);
  const response=await fetch('https://api.hyperliquid-testnet.xyz/info',{method:'POST',
    headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(15000),
    body:JSON.stringify({type:'userFills',user:wallet})});
  assert(response.ok);
  const [fill]=await response.json();
  assert.equal(BigInt(fill.cloid),trade.cloid);
  assert.equal(parseUnits(fill.sz,8),size);
  assert.equal(size*parseUnits(fill.px,8)/100000000n,usd);
  const settled=event(await receipt(side+(token?'Confirm':'Settle')),'Settled');
  assert.deepEqual([...settled],[id,token,size,usd,protocol,reward,reserved.protocol+reserved.reward-protocol-reward]);
  for(const [part,recipient,due] of [[1,reserved.treasury,protocol],[2,reserved.provider,reward]]){
    const paid=await receipt(side+'Pay'+part);
    const log=paid.logs.find(l=>l.address==='0x3333333333333333333333333333333333333333');
    const [raw]=coder.decode(['bytes'],log.data);
    assert.equal(getAddress('0x'+log.topics[1].slice(-40)),wallet);
    assert.equal(raw,'0x01000006'+coder.encode(['address','uint64','uint64'],[recipient,token,due]).slice(2));
    assert.deepEqual([...event(await receipt(side+'Ack'+part),'Debited')],[id,token,BigInt(part),due]);
  }
  const fees=await read('fees',id,token);
  assert(fees.settled && fees.protocol===0n && fees.reward===0n);
  assert.equal((await read('orders',id)).state,4n);
  assert.equal((await read('pending',id,token)).height,0n);
  console.log(side,fill.px,fill.sz,token?'HYPE':'USDC',protocol,reward);
}
assert.deepEqual([...(await read('quote',false,10000000000n,1000000000n))],[999000000n,999000000n,349650n,149850n]);
const probe='tests/SpendSpot.sol',file='contracts/testnet/EavefiSpotSpendV1.sol';
const actor=Wallet.createRandom().address;
const out=JSON.parse(solc.compile(JSON.stringify({language:'Solidity',sources:{[probe]:{content:source(probe)}},
  settings:{viaIR:true,optimizer:{enabled:true,runs:200},evmVersion:'cancun',outputSelection:{
    [file]:{'EavefiSpotSpendV1':['evm.bytecode.object']},[probe]:{'*':['abi','evm.deployedBytecode.object']}}}}),
  {import:name=>{
    let contents=source(name.startsWith('@')?'node_modules/'+name:name);
    if(name===file) contents=contents.replace('READER.readFor(', 'IEaveRead('+actor+').readFor(');
    if(name==='contracts/testnet/EavefiSpotV1.sol') contents=contents.replace('(ok, raw) = endpoint.staticcall{gas: 300_000}(args);',
      '(ok, raw) = address('+actor+').staticcall(abi.encodeWithSignature("core(address,bytes)",endpoint,args)); if(ok) raw=abi.decode(raw,(bytes));');
    return {contents};
  }}));
for(const issue of out.errors??[]) if(issue.severity==='error') throw Error(issue.formattedMessage);
const fixtures=out.contracts[probe];
const code=a=>'0x'+a.evm.deployedBytecode.object;
const block=await rpc('eth_blockNumber',[]);
const runtime=await rpc('eth_call',[{data:'0x'+out.contracts[file].EavefiSpotSpendV1.evm.bytecode.object},block]);
assert(runtime.length>2);
const overrides={
  [factory]:{code:runtime,state:{}},
  [actor]:{code:code(fixtures.SpendProbe)},
};
const probeApi=new Interface(fixtures.SpendProbe.abi);
for(const [name,args] of [['run',[true,true]],['run',[false,true]],['run',[true,false]],['run',[false,false]],['pair',[]]]){
  const data=probeApi.encodeFunctionData(name,args);
  const result=await rpc('eth_call',[{to:actor,data},block,overrides]);
  assert.equal(probeApi.decodeFunctionResult(name,result)[0],true);
  console.log('Chain 998 replay',Number(block),name,args);
}
