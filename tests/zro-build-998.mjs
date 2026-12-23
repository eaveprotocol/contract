// Test-only market fixture. Sources are adapted in memory. Never overwrite
// production artifacts or present the ZRO order as a HYPE strategy.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {publishedName,publishedSources} from './published-998.mjs';
import {keccak256} from 'ethers';
import solc from 'solc';
import {marginSources} from '../scripts/v1-margin.mjs';

const sources=publishedSources(marginSources);
function replace(name,before,after,count=1) {
  const s=sources['contracts/'+publishedName(name)+'.sol'];
  assert.equal(s.content.split(before).length-1,count,name+' fixture needs review');
  s.content=s.content.replaceAll(before,after);
}

function compile(file,name) {
  file=publishedName(file);
  name=publishedName(name);
  const input={language:'Solidity',sources,settings:{
    evmVersion:'cancun',viaIR:true,optimizer:{enabled:true,runs:1},
    outputSelection:{[file]:{[name]:['abi','evm.bytecode.object','evm.deployedBytecode.object','evm.deployedBytecode.immutableReferences']}}
  }};
  const result=JSON.parse(solc.compile(JSON.stringify(input),{import:path=>{
    assert(path.startsWith('@openzeppelin/')&&!path.includes('..'));
    return {contents:readFileSync('node_modules/'+path,'utf8')};
  }}));
  for(const err of result.errors??[]) if(err.severity==='error') throw Error(err.formattedMessage);
  const {abi,evm}=result.contracts[file][name];
  const runtime='0x'+evm.deployedBytecode.object;
  const bytecode='0x'+evm.bytecode.object;
  assert((runtime.length-2)/2<=24576);
  assert((bytecode.length-2)/2+(name===publishedName('EavefiPerpV1')?128:0)<=49152);
  return {abi,runtime,bytecode,immutableReferences:evm.deployedBytecode.immutableReferences};
}

const reader='HyperEVMRead',gateway='v1/EavefiCoreHedgeV1',direction='v1/EavefiPerpV1';
replace(reader,'block.chainid != 999 && block.chainid != 998','block.chainid != 998');
replace(reader,'bool main = block.chainid == 999;', 'bool main = false;');
replace(reader,'[uint32(3), 4, 135, 0]', '[uint32(3), 4, 32, 0]');
replace(reader,'[uint32(0), 1242, 1105, 1279]', '[uint32(0), 1242, 0, 1279]');
replace(reader,'"HYPE"','"ZRO"',2);
replace(reader,'[uint8(5), 4, 2, 2]', '[uint8(5), 4, 1, 2]');
replace(reader,'error UnsupportedChain();','error UnsupportedChain(); constructor(){ if(block.chainid!=998) revert UnsupportedChain(); }');
const feed=compile('contracts/HyperEVMRead.sol','HyperEVMRead');

replace('EavefiSequence','asset == 1 ? 4 : 2','asset == 1 ? 4 : asset == 2 ? 1 : 2');
replace('EavefiSequence','EIP712("Eave Sequence", "3")','EIP712("Eave ZRO 998", "3")');
replace(gateway,'block.chainid != 998 && block.chainid != 999','block.chainid != 998',4);
replace(gateway,'block.chainid!=expectedChain','block.chainid!=998 || expectedChain!=998');
replace(gateway,'block.chainid==999 ? 159 : 135','32');
replace(gateway,'LOT_E8 = 1_000_000;', 'LOT_E8 = 10_000_000;');
// Normalize E5 to E8. Only price ticks change, slippage stays in basis points.
replace(gateway,'* 10_000','* 1_000',3);
replace(gateway,'tick = 10_000;','tick = 1_000;');
replace(direction,'uint256 tick = 10_000;', 'uint256 tick = 1_000;');
replace(gateway,'0x63b1937b5ac12cd38f00265fb1c09d4c5e14aff602523e254a99cd4f54b5c360',keccak256(feed.runtime));
const engine=compile('contracts/v1/EavefiPerpV1.sol','EavefiPerpV1');
mkdirSync('dist/zro-998',{recursive:true});
const profile={chainId:998,name:'ZRO',asset:32,szDecimals:1,domain:'Eave ZRO 998',feed,engine};
writeFileSync('dist/zro-998/profile.json',JSON.stringify(profile));
console.log('Testnet only',profile.domain,'reader',keccak256(feed.runtime),'engine init bytes',(engine.bytecode.length-2)/2+128);
