import {compileFiles} from './compile.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
import {fingerprint} from './hedge-release.mjs';
export const marginSources=['HyperEVMRead','IEaveRead','IEavefiBoundary','EavefiCoreWalletV1','TriggerRoyalties','EavefiSequence','EavefiOrderGate','v1/EavefiCoreHedgeV1','v1/EavefiPerpV1'].map(x=>'contracts/'+x+'.sol');
if(import.meta.main){
  const artifacts=compileFiles(marginSources,console.log,{runs:1});
  mkdirSync('dist/candidate',{recursive:true});
  for(const name of ['EavefiCoreHedgeV1','EavefiPerpV1']){
    const init=(artifacts[name].bytecode.length-2)/2+128;
    console.log(name,'including constructor',init);
    if(init>49152) throw Error('Init size exceeded');
  }
  const save=(name,value)=>writeFileSync('dist/candidate/'+name+'.json',JSON.stringify(value,null,2)+'\n');
  save('margin',artifacts);
  save('hedges',{exits:fingerprint(artifacts),perp:fingerprint(artifacts,'EavefiPerpV1')});
}
