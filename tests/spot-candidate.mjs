// Read-only chain 998. First check the unmodified constructor against live
// precompiles. Replay deterministic ledger and clock transitions separately.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {toBeHex,zeroPadValue,Interface,Wallet,ContractFactory,keccak256} from 'ethers';
import solc from 'solc';
import {testnetRpc as rpc} from '../scripts/v1-rpc.mjs';
import build from '../dist/candidate/contracts.json' with {type:'json'};

const block=await rpc('eth_blockNumber',[]);
assert.equal(await rpc('eth_chainId',[]),'0x3e6');
const owner='0x8AA81CCa514caAF9aC9167683d0218A11439fd52';
const treasury='0x74A7d6307E42751F7965212e4d6011b77EeF5258';
const a=build.EavefiSpotFactory;
const factory=new ContractFactory(a.abi,a.bytecode);
const init=async chain=>({...await factory.getDeployTransaction(chain,owner,treasury),from:owner});
const data=await init(998);
assert((data.data.length-2)/2<=49152);
assert.equal(keccak256(await rpc('eth_call',[data,block])),keccak256(a.runtime));
await assert.rejects(rpc('eth_call',[await init(999),block]),e=>e.code!=='RPC_LIMIT');
console.log('Factory constructor, chain guards, treasury, HYPE/USDC metadata on 998',Number(block));
const actor=Wallet.createRandom().address;
const probe='tests/SpotCandidate.sol';
const source=file=>readFileSync(file,'utf8');
const out=JSON.parse(solc.compile(JSON.stringify({language:'Solidity',sources:{[probe]:{content:source(probe)}},
  settings:{viaIR:true,optimizer:{enabled:true,runs:1},evmVersion:'cancun',outputSelection:{
    '*':{'*':['abi','storageLayout','evm.deployedBytecode.object','evm.deployedBytecode.immutableReferences']}}}}),
  {import:name=>{
    let contents=source(name.startsWith('@')?'node_modules/'+name:name);
    if(name.endsWith('/EavefiSpotFactory.sol')) contents=contents.replaceAll('block.timestamp','ITestClock('+actor+').nowTime()')+
      '\ninterface ITestClock { function nowTime() external view returns(uint256); }';
    if(name.endsWith('/EavefiSpotMarket.sol')) contents=contents.replaceAll('_checkMarket();','').replace(
      '(ok, raw) = endpoint.staticcall{gas: 300_000}(args);',
      '(ok, raw) = address('+actor+').staticcall(abi.encodeWithSignature("core(address,bytes)",endpoint,args)); if(ok) raw=abi.decode(raw,(bytes));');
    return {contents};
  }}));
for(const issue of out.errors??[]) if(issue.severity==='error') throw Error(issue.formattedMessage);
const fixture=out.contracts[probe].SpendProbe;
const api=new Interface(fixture.abi);
const implementation=out.contracts['contracts/v1/EavefiSpotFactory.sol'].EavefiSpotFactory;
const market=out.contracts['contracts/v1/EavefiSpotMarket.sol'].EavefiSpotMarket;
const slot=(contract,field)=>toBeHex(BigInt(contract.storageLayout.storage.find(v=>v.label===field).slot),32);
const executor=toBeHex(0xe001,20),prices=toBeHex(0xe002,20);
const marketCode=Buffer.from(market.evm.deployedBytecode.object,'hex');
for (const {start,length} of Object.values(market.evm.deployedBytecode.immutableReferences).flat()) {
  assert.equal(length,32);
  marketCode.set(Buffer.from(executor.slice(2),'hex'),start+12);
}
const overrides={
  [actor]:{code:'0x'+fixture.evm.deployedBytecode.object,state:{}},
  [executor]:{code:'0x'+implementation.evm.deployedBytecode.object,state:{[slot(implementation,'market')]:zeroPadValue(prices,32)}},
  [prices]:{code:'0x'+marketCode.toString('hex'),state:{[slot(market,'treasury')]:zeroPadValue(actor,32)}}
};
const tag=await rpc('eth_blockNumber',[]);
for(const [name,args] of [['run',[true,true]],['run',[false,true]],['run',[true,false]],['run',[false,false]],['pair',[]],['emptyIoc',[true]],['emptyIoc',[false]],['recovery',[true]],['recovery',[false]]]){
  const data=api.encodeFunctionData(name,args);
  console.log('998 replay',Number(tag),name,args);
  const result=await rpc('eth_call',[{to:actor,data},tag,overrides]);
  assert.equal(api.decodeFunctionResult(name,result)[0],true);
}
console.log('Spot candidate checks passed.');
