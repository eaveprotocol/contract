import {ContractFactory,keccak256} from 'ethers';
import assert from 'node:assert/strict';
import {testnetRpc as rpc} from '../scripts/v1-rpc.mjs';
import artifacts from '../dist/candidate/margin.json' with {type:'json'};
import releases from '../dist/candidate/hedges.json' with {type:'json'};
import spot from '../dist/candidate/contracts.json' with {type:'json'};
const reader='0x958013415f2f9b53a7794D1be25693978287d26e';
const admin='0x8AA81CCa514caAF9aC9167683d0218A11439fd52';
const recipient='0x74A7d6307E42751F7965212e4d6011b77EeF5258';
assert.equal(await rpc('eth_chainId',[]),'0x3e6');
const block=await rpc('eth_blockNumber',[]);
assert.equal(keccak256(await rpc('eth_getCode',[reader,block])),keccak256(spot.HyperEVMRead.runtime));
for(const [name,key] of [['EavefiCoreHedgeV1','exits'],['EavefiPerpV1','perp']]){
  const a=artifacts[name];
  const deploy=new ContractFactory(a.abi,a.bytecode);
  const tx={...await deploy.getDeployTransaction(998,reader,admin,recipient),from:admin};
  const bytes=(tx.data.length-2)/2;
  assert(bytes<=49152);
  const hex=await rpc('eth_call',[tx,block]);
  const masked=Buffer.from(hex.slice(2),'hex');
  assert(masked.length<=24576);
  for(const [start,n] of releases[key].engine.ranges) masked.fill(0,start,start+n);
  assert.equal(keccak256(masked),releases[key].engine.hash);
  console.log(name,Number(block),'creation',bytes,'runtime',masked.length);
}

// The position precompile on 998 sees an empty account. Simulate three
// distinct parties reconciling an absent or already closed partial fill.
import solc from 'solc';
import {readFileSync} from 'node:fs';
import {toBeHex,zeroPadValue,concat,Interface,Wallet} from 'ethers';
const read=file=>readFileSync(file,'utf8');
const probe='tests/MarginCandidate.sol',source='contracts/v1/EavefiCoreHedgeV1.sol';
function compile(file,contract,selection) {
  const output=JSON.parse(solc.compile(JSON.stringify({language:'Solidity',
    sources:{[file]:{content:read(file)}},
    settings:{outputSelection:{[file]:{[contract]:selection}}}
  }),{import:f=>({contents:read(f.startsWith('@')?'node_modules/'+f:f)})}));
  for (const issue of output.errors??[]) if(issue.severity==='error') throw Error(issue.formattedMessage);
  return output.contracts[file][contract];
}
const layout=compile(source,'EavefiHedgeFactoryV1',['storageLayout']).storageLayout.storage;
const slot=name=>keccak256(concat([toBeHex(7,32),toBeHex(BigInt(layout.find(v=>v.label===name).slot),32)]));
const simulation=compile(probe,'MarginProbe',['abi','evm.deployedBytecode.object']);
const actor=Wallet.createRandom().address;
const factory=artifacts.EavefiHedgeFactoryV1;
const runtime=Buffer.from(factory.runtime.slice(2),'hex');
const refs=Object.values(factory.immutableReferences);
assert.equal(refs.length,1);
for(const {start,length} of refs[0]){
  assert.equal(length,32);
  runtime.set(Buffer.from(actor.slice(2),'hex'),start+12);
}
const gateway=toBeHex(0xe011,20);
const setup={
  [gateway]:{code:'0x'+runtime.toString('hex'),state:{
    [slot('orderWallet')]:zeroPadValue(actor,32),
    [slot('submittedIntent')]:toBeHex(7,32),
    [slot('submittedTime')]:toBeHex(1,32),
  }},
  [actor]:{code:'0x'+simulation.evm.deployedBytecode.object,state:{}}
};
const i=new Interface(simulation.abi);
for(const partial of [true,false]) {
  const request={to:actor,data:i.encodeFunctionData('run',[partial])};
  const result=await rpc('eth_call',[request,'latest',setup]);
  assert.equal(i.decodeFunctionResult('run',result)[0],true);
  console.log('998 factory agreement test, partial =',partial);
}
