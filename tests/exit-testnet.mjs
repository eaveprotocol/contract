// Testnet RPC simulations only. No signing, persistence, funded trades or local EVM.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Interface, ContractFactory } from 'ethers';
import solc from 'solc';
import { snapshot, testnetRpc } from '../scripts/v1-rpc.mjs';
import { positions } from '../scripts/v1-positions.mjs';

const owner = '0x8AA81CCa514caAF9aC9167683d0218A11439fd52';
const factory = '0xFE758C1699D56a4536a24e1A16ca551e50afA1B2';
const probe = '0xd508Ec2F1b321ff2756ac7A5F3Fb20333901D190';
const releases = JSON.parse(readFileSync('dist/v1/hedges.json'));
const file = 'tests/ExitProbe.sol', stop = 'tests/StopProbe.sol';
const result = JSON.parse(solc.compile(JSON.stringify({
  language:'Solidity', sources:{[stop]:{content:readFileSync(stop,'utf8')}, [file]:{content:readFileSync(file,'utf8')}},
  settings:{viaIR:true, evmVersion:'cancun', optimizer:{enabled:true,runs:200},
    outputSelection:{[stop]:{StopProbe:['abi','evm.bytecode.object']}, [file]:{RegistrationExpiryProbe:['abi','evm.deployedBytecode.object'],ExitProbe:['abi','evm.deployedBytecode.object']}}},
}),{import(name) {
  const path = name.startsWith('@openzeppelin/') ? 'node_modules/'+name : name;
  let contents = readFileSync(path,'utf8');
  if (name==='contracts/testnet/EavefiCoreHedgeV1.sol') {
    // Synthetic isolated 1 HYPE positions with a controlled entry for each branch.
    const target = 'address(0x800).staticcall';
    assert.equal(contents.split(target).length,2);
    contents = contents.replace(target, 'address('+probe+').staticcall');
  }
  if (name==='contracts/EavefiSequence.sol') {
    contents = contents.replace('private counts;', 'internal counts;')
      .replace(/(function _settle\([^)]+\)) private /, '$1 internal ');
  }
  return {contents};
}}));
for (const issue of result.errors ?? []) if (issue.severity==='error') throw Error(issue.formattedMessage);
const {abi,evm} = result.contracts[file].ExitProbe;
const iface = new Interface(abi);
const page = await positions({factory:factory.toLowerCase(),owner,releases,index:1});
assert.equal(page.exits,false);
assert.ok(page.count>=3);
const head = await snapshot(owner);
const data = await testnetRpc('eth_call',[
  {from:owner,to:probe,data:iface.encodeFunctionData('run')},'0x'+head.block.toString(16),
  {[probe]:{code:'0x'+evm.deployedBytecode.object}},
]);
const [mark,ask,closes,revision] = iface.decodeFunctionResult('run',data);
assert.equal(closes,3n);
assert.equal(revision,10n);
console.log({block:head.block,mark,ask,closes,revision,syntheticPosition:true,broadcast:false});
const longExit = await testnetRpc('eth_call',[
  {from:owner,to:probe,data:iface.encodeFunctionData('runLong')},'0x'+head.block.toString(16),
  {[probe]:{code:'0x'+evm.deployedBytecode.object}},
]);
assert.deepEqual([...iface.decodeFunctionResult('runLong',longExit)], [3n,4n]);
console.log({block:head.block,longExits:'TP, SL, reduce-only',syntheticPosition:true,broadcast:false});


const artifact = result.contracts[stop].StopProbe;
const engine = new Interface(['function reader() view returns(address)','function feeToken() view returns(address)']);
const snap = head;
const [reader] = await snap.read(page.engine,engine,'reader');
const [token] = await snap.read(page.engine,engine,'feeToken');
const creation = await new ContractFactory(artifact.abi, artifact.evm.bytecode.object)
  .getDeployTransaction(reader,page.factory,token);
const runtime = await snap.call({from:owner,data:creation.data});
assert.ok(runtime.length>2);
console.log({block:snap.block,syntheticSettlements:5,broadcast:false});

const expiry = result.contracts[file].RegistrationExpiryProbe;
const policy = new Interface(expiry.abi);
const target = '0x0000000000000000000000000000000000421098';
const expiryResult = await testnetRpc('eth_call',[
  {from:owner,to:target,data:policy.encodeFunctionData('checkExpiry')},'0x'+snap.block.toString(16),
  {[target]:{code:'0x'+expiry.evm.deployedBytecode.object}},
]);
assert.equal(policy.decodeFunctionResult('checkExpiry',expiryResult)[0],true);
console.log({block:snap.block,registrationAndExits:'30 days accepted, 30 days + 1s rejected',broadcast:false});
