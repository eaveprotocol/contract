import {compileFiles} from './compile.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
import {keccak256,Interface} from 'ethers';
export const sources=['contracts/HyperEVMRead.sol','contracts/IEaveRead.sol','contracts/EavefiCoreWalletV1.sol','contracts/v1/EavefiSpotMarket.sol','contracts/v1/EavefiSpotFactory.sol'];
if(import.meta.main) {
  const artifacts=compileFiles(sources,console.log,{runs:1});
  // Perpetual engines pin the existing 200-run reader fingerprint.
  artifacts.HyperEVMRead=compileFiles(sources.slice(0,2),console.log).HyperEVMRead;
  mkdirSync('dist/candidate',{recursive:true});
  const save=(name,value)=>writeFileSync('dist/candidate/'+name+'.json',JSON.stringify(value,null,2)+'\n');
  save('contracts',artifacts);
  const {EavefiSpotFactory:f,EavefiSpotAccount:w}=artifacts;
  save('spot',{factory:f.abi,wallet:w.abi,hash:keccak256(f.runtime)});
  for(const x of new Interface(f.abi).fragments) if(x.type==='function')console.log(x.name,x.selector);
}
