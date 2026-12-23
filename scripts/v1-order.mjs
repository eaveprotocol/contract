// Offline only. Contract addresses come from the verified release record.
import {readFileSync} from 'node:fs';
import {getAddress,Interface,verifyTypedData} from 'ethers';
import {candidatePlan} from './v1-plans.mjs';
import {perpWire} from '../lib/policy.mjs';
const json=file=>JSON.parse(readFileSync(file,'utf8'));
const [kind,file,signature]=process.argv.slice(2);
const release=json('dist/candidate/deployment.json');
const result=candidatePlan(json(file),release,kind);
const artifacts=json('dist/candidate/margin.json');
const {domain,message,types}=result;
const chainId=domain.chainId,from=message.owner,to=domain.verifyingContract;
const engine=new Interface(artifacts[kind==='perp'?'EavefiPerpV1':'EavefiCoreHedgeV1'].abi);
if(signature) {
  if(verifyTypedData(domain,types,message,signature)!==from) throw Error('Wrong signature');
  const wire=kind==='perp'?perpWire(message):message;
  result.transaction={chainId,from,to,data:engine.encodeFunctionData('register',[wire,signature])};
}
const token=chainId===999?'0xb88339CB7199b77E23DB6E890353E22632Ba630f':'0x2B3370eE501B4a559b57D449569354196457D8Ab';
const usdc=new Interface(['function approve(address,uint256)']);
result.approval={from,to:token,chainId,data:usdc.encodeFunctionData('approve',[to,result.totalFeeLimitE6])};
const factory=new Interface(artifacts.EavefiHedgeFactoryV1.abi);
result.factory=getAddress(release[kind].factory);
result.createWalletCalls=result.limits.map(({feeLimitE6})=>({
  chainId,from,to:result.factory,data:factory.encodeFunctionData('createHedgeWallet',[feeLimitE6])
}));
console.log(JSON.stringify(result,(_,v)=>typeof v==='bigint'?v.toString():v,2));
