// Offline creation data or read-only deployment verification. No signer or
// transaction transport. Derive public addresses and start heights from receipts.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {ContractFactory,Interface,ZeroAddress,getAddress,keccak256} from 'ethers';
import {verifyProxy} from './v1-integrity.mjs';
import {config} from '../lib/config.mjs';
import {limitedJSON} from '../lib/limits.mjs';
const read=path=>JSON.parse(readFileSync(path,'utf8'));
function currentBuild() {
  return {base:read('dist/candidate/contracts.json'), wallet:read('dist/v1/wallet.json'),
    margin:read('dist/candidate/margin.json')};
}
function deploymentTypes({base,wallet,margin}) {
  return {reader:base.HyperEVMRead,wallet:wallet.EavefiCoreWalletFactoryProxy,
    spot:base.EavefiSpotFactory,hedge:margin.EavefiCoreHedgeV1,perp:margin.EavefiPerpV1};
}
const addr=s=>{
  const a=getAddress(s);
  assert(a!==ZeroAddress && BigInt(a)>65535n && a!=='0x3333333333333333333333333333333333333333','Invalid address');
  return a;
};
function royaltySettings(input) {
  const deployer=Object.hasOwn(input,'deployer') ? addr(input.deployer) : undefined;
  const treasury=Object.hasOwn(input,'treasury') ? addr(input.treasury) : deployer;
  assert(treasury,'Provide the direct deployer or an explicit treasury');
  return {deployer,treasury};
}
export async function plan(input,reader) {
  return creationPlan(input,reader,deploymentTypes(currentBuild()));
}
async function creationPlan(input,reader,types) {
  const {chainId}=input;
  assert(chainId===999 || chainId===998);
  const admin=addr(input.administrator), {deployer,treasury}=royaltySettings(input);
  const args={reader:[],wallet:[admin],spot:[chainId,admin,treasury]};
  if(reader) args.hedge=args.perp=[chainId,addr(reader),admin,treasury];
  const txs={};
  for(const [key,values] of Object.entries(args)){
    const {abi,bytecode}=types[key];
    const {data}=await new ContractFactory(abi,bytecode).getDeployTransaction(...values);
    const size=(data.length-2)/2;
    assert(size<=49152);
    txs[key]={chainId,...(deployer ? {from:deployer} : {}),data,value:'0x0',size};
  }
  return txs;
}
export async function verify(input,rpc) {
  return verifyBuild(input,rpc,currentBuild(),readFileSync('dist/candidate/pins.json'));
}
export async function verifyBuild(input,rpc,{base,wallet,margin},pins) {
  const types=deploymentTypes({base,wallet,margin});
  const {chainId,transactions}=input;
  assert(chainId===998 || chainId===999);
  assert.equal(await rpc('eth_chainId',[]),'0x'+chainId.toString(16));
  const admin=addr(input.administrator),{deployer,treasury}=royaltySettings(input);
  const head=await rpc('eth_getBlockByNumber',['latest',false]);
  const block=head.number;
  const code=to=>rpc('eth_getCode',[to,block]);
  const storage=(to,key)=>rpc('eth_getStorageAt',[to,key,block]);
  const get=async(to,contract,label)=>{
    const abi=new Interface(contract.abi);
    const data=abi.encodeFunctionData(label);
    return abi.decodeFunctionResult(label,await rpc('eth_call',[{to,data},block]))[0];
  };
  const out={chainId,release:createHash('sha256').update(pins).digest('hex')};
  let txs=await creationPlan(input,undefined,types);
  for(const key of Object.keys(types)) {
    const hash=transactions[key];
    assert(/^0x[0-9a-f]{64}$/i.test(hash),'Missing '+key+' deployment transaction');
    const [tx,r]=await Promise.all([rpc('eth_getTransactionByHash',[hash]),rpc('eth_getTransactionReceipt',[hash])]);
    if(deployer) {
      assert.equal(addr(tx.from),deployer,'Wrong deployer for '+key);
      assert.equal(addr(r.from),deployer,'Wrong receipt sender for '+key);
    }
    assert(r.transactionHash===hash && tx.hash===hash && tx.to===null && r.status==='0x1' &&
      tx.blockHash===r.blockHash && tx.blockNumber===r.blockNumber && Number(r.blockNumber)<=Number(block) &&
      (await rpc('eth_getBlockByNumber',[r.blockNumber,false])).hash===r.blockHash &&
      BigInt(tx.value)===0n && tx.input===txs[key].data, 'Creation mismatch for '+key);
    const address=addr(r.contractAddress);
    const height=Number(r.blockNumber);
    assert(Number.isSafeInteger(height)&&height>0);
    const contract=types[key];
    const runtime=await code(address);
    const masked=Buffer.from(runtime.slice(2),'hex');
    for(const {start,length} of Object.values(contract.immutableReferences).flat()) masked.fill(0,start,start+length);
    assert.equal(keccak256(masked),keccak256(contract.runtime),key+' runtime');
    if(key==='reader'){
      out.reader=address;
      txs=await creationPlan(input,address,types);
    } else if(key==='wallet'){
      await verifyProxy({code,storage},address,wallet.EavefiCoreWalletFactory);
      assert.equal(await get(address,wallet.EavefiCoreWalletFactory,'owner'),admin);
      out.wallet=address;
    } else {
      const spot=key==='spot';
      const factory=spot?address:addr(await get(address,contract,'boundary'));
      const gate=spot?contract:margin.EavefiHedgeFactoryV1;
      assert.equal(await get(factory,gate,'deploymentBlock'),BigInt(height));
      const governor=spot?addr(await get(factory,gate,'market')):factory;
      const adminABI=spot?base.EavefiSpotMarket:gate;
      assert.equal(await get(governor,adminABI,'owner'),admin);
      assert.equal(await get(governor,adminABI,'treasury'),treasury);
      if(spot) await get(address,contract,'book');
      else {
        assert.equal(await get(factory,gate,'sequence'),address);
        assert.equal(await get(address,contract,'reader'),out.reader);
        assert.equal(await get(address,contract,'feeToken'),chainId===999?
          '0xb88339CB7199b77E23DB6E890353E22632Ba630f':'0x2B3370eE501B4a559b57D449569354196457D8Ab');
      }
      out[key]={factory,fromBlock:height,...(spot?{market:governor}:{engine:address})};
    }
  }
  assert.equal((await rpc('eth_getBlockByNumber',[block,false])).hash,head.hash);
  return out;
}
// Only replay read requests. Keep the original block tag even after rate limiting.
export function releaseRpc(chainId, pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))) {
  assert(chainId===998 || chainId===999);
  const {rpc:url}=config({EAVE_NETWORK:chainId===999?'mainnet':'testnet'});
  return async (method,params)=>{
    assert(['eth_chainId','eth_getTransactionByHash','eth_getTransactionReceipt','eth_getBlockByNumber',
      'eth_getCode','eth_getStorageAt','eth_call'].includes(method));
    for (let attempt=0;attempt<6;attempt++) {
      const response=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
        headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
      if(response.status===429) {
        await response.body?.cancel();
      } else {
        const reply=await limitedJSON(response);
        if(reply?.error?.code!==-32005 && reply?.error?.message!=='rate limited') {
          assert(reply?.id===1 && !reply.error && reply.result!=null,method+' failed');
          return reply.result;
        }
      }
      if(attempt<5) await pause(15000);
    }
    throw Error(method+' rate limited');
  };
}
if(import.meta.main){
  const [mode,file,reader]=process.argv.slice(2);
  const input=read(file);
  if(mode==='plan') console.log(JSON.stringify(await plan(input,reader),null,2));
  else {
    assert.equal(mode,'verify');
    const result=await verify(input,releaseRpc(input.chainId));
    writeFileSync('dist/candidate/deployment.json',JSON.stringify(result,null,2)+'\n');
    for (const key of ['spot','hedge','perp']){
      const {factory,fromBlock}=result[key];
      console.log('node eavefi-trigger.mjs '+(result.chainId===999?'--mainnet ':'')+'--candidate '+key+' --factory '+factory+' --from-block '+fromBlock+' --caller YOUR_ADDRESS --follow');
    }
  }
}
