// Read-only verification of the deployed GTC lifecycle, followed by a test-only price replay.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AbiCoder, Interface, getAddress, Wallet} from 'ethers';
import solc from 'solc';
import {testnetRpc as rpc} from '../scripts/v1-rpc.mjs';

const factory='0x6381B4Ce775601D69D2E00Ea4913C34540f16317';
const child='0x6449b501134319A2AFBdF1e51268Aee5881849d3';
const id='0x51e5dc30d1b88ccb0c99a543ce0b454be21125d7ae4dfe0479f305ef60f20f5e';
const cloid='0x'+id.slice(-32);
const source=file=>readFileSync(file,'utf8');
const artifact=JSON.parse(source('dist/contracts.json')).EavefiSpotGtcV1;
const F=new Interface(artifact.abi);
assert.equal(await rpc('eth_chainId',[]),'0x3e6');
const deployment=await rpc('eth_getTransactionByHash',['0x67a9090787e7974d6ca17ba3c897e93748320fc76c54eda00cda07e62df5ce2e']);
assert.equal(deployment.input===artifact.bytecode,true,'Build differs from deployment');
const coder=AbiCoder.defaultAbiCoder();
const receipt=async hash=>{
  const r=await rpc('eth_getTransactionReceipt',[hash]);
  assert.equal(r.status,'0x1');
  assert.equal(getAddress(r.to),factory);
  return r;
};
for (const [hash,event,prefix] of [
  ['0x040efb8de73376a0e3a4dd910d16dc2653db4c03bbcfeb823436ee80bdcf0cda','Placed','0x01000001'],
  ['0xe64bfee47378270737913d15b69de477aac6eaea33f5850b21950ea214d2e065','CancelRequested','0x0100000b'],
]) {
  const r=await receipt(hash);
  const writer=r.logs.find(l=>l.address==='0x3333333333333333333333333333333333333333');
  assert.equal(getAddress('0x'+writer.topics[1].slice(-40)),child);
  const [raw]=coder.decode(['bytes'],writer.data);
  assert.equal(raw.slice(0,10),prefix);
  const payload=event==='Placed'
    ? coder.encode(['uint32','bool','uint64','uint64','bool','uint8','uint128'],[11035,false,16000000000n,8000000n,false,2,cloid])
    : coder.encode(['uint32','uint128'],[11035,cloid]);
  assert.equal(raw,prefix+payload.slice(2));
  const log=r.logs.find(l=>l.topics[0]===F.getEvent(event).topicHash);
  assert.equal(F.parseLog(log).args.id,id);
}
const r=await receipt('0x57cbb3fc59791da09e659f363ac62ceb86806846dd111c009ac8ba8f00d069d9');
const events=r.logs.map(l=>F.parseLog(l));
const closed=events.find(l=>l.name==='Closed').args;
assert.deepEqual([...closed],[id,0n,0n]);
assert.equal(events.find(l=>l.name==='RoyaltyReleased').args[1],6400n);
const response=await fetch('https://api.hyperliquid-testnet.xyz/info',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({type:'orderStatus',user:child,oid:cloid}),signal:AbortSignal.timeout(12000)});
assert(response.ok);
const {order}=await response.json();
assert.equal(order.status,'canceled');
assert.equal(order.order.cloid,cloid);
assert.equal(order.order.sz,order.order.origSz);
console.log('Live GTC and cancel used the same child and cloid. Core cancelled. Full fee reserve refunded.');

// Override only read dependencies and the test fee token for this one non-persistent call.
const probe='tests/GtcCancel.sol',file='contracts/testnet/EavefiSpotGtcV1.sol';
const actor=Wallet.createRandom().address;
const out=JSON.parse(solc.compile(JSON.stringify({language:'Solidity',sources:{[probe]:{content:source(probe)}},
  settings:{viaIR:true,optimizer:{enabled:true,runs:200},evmVersion:'cancun',outputSelection:{
    [file]:{'EavefiSpotGtcV1':['evm.bytecode.object']},[probe]:{'*':['abi','evm.deployedBytecode.object']}}}}),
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
const runtime=await rpc('eth_call',[{data:'0x'+out.contracts[file].EavefiSpotGtcV1.evm.bytecode.object},block]);
assert(runtime.length>2);
const overrides={
  [factory]:{code:runtime,state:{}},
  [actor]:{code:code(fixtures.GtcProbe)},
  '0x2B3370eE501B4a559b57D449569354196457D8Ab':{code:code(fixtures.GtcFeeFixture),state:{}},
};
const probeApi=new Interface(fixtures.GtcProbe.abi);
const result=await rpc('eth_call',[{to:actor,data:probeApi.encodeFunctionData('run')},block,overrides]);
assert.equal(probeApi.decodeFunctionResult('run',result)[0],true);
console.log('Chain 998 replay passed. Bid threshold, restricted caller, duplicate, hold, partial fill and fee split.',Number(block));
