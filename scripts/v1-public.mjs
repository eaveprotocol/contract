import {build} from 'esbuild';
import {candidatePins} from './v1-pins.mjs';
import {writeFileSync,readFileSync} from 'node:fs';
import {keccak256} from 'ethers';
const read=file=>JSON.parse(readFileSync('dist/candidate/'+file+'.json'));
const spot=read('contracts'), margin=read('margin');
const save=(file,v)=>writeFileSync('dist/candidate/'+file+'.json',JSON.stringify(v,null,2)+'\n');
for(const chain of [998,999]){
  await build({stdin:{
    contents:[
      "export {prepareRequest} from './scripts/v1-requests.mjs';",
      "export {positions,preparePosition} from './scripts/v1-positions.mjs';",
      "export {readStrategy,amend,prepareAmendment,inspectStage,funding,prepareFeeAction} from './scripts/v1-amendments.mjs';",
      "export {checkReceipt} from './scripts/v1-receipt.mjs';",
      "export {testnetRpc} from './scripts/v1-rpc.mjs';",
      "export {checkV1Expiry,v1MaxSeconds} from './scripts/v1-expiry.mjs';",
    ].join('\n'),resolveDir:process.cwd(),loader:'js'},
    outfile:'dist/candidate/client-'+chain+'.mjs',bundle:true,format:'esm',charset:'utf8',
    define:{__V1_RELEASE_CHAIN__:String(chain)},platform:'browser',target:'es2022',external:['ethers']});
}
save('pins',candidatePins(spot,margin));
if(keccak256(spot.HyperEVMRead.runtime)!=='0xf6d7ba91fe13f62e9780ad299710527312fd49f8f11ce8f4b912ab5506bbd37a')
  throw Error('Reader build mismatch');
