// Recheck the isolated ZRO rehearsal without loading a signer or sending orders.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AbiCoder,ContractFactory,Interface,ZeroHash,getAddress,getBytes,keccak256,parseUnits,formatUnits} from 'ethers';
import {testnetRpc} from '../scripts/v1-rpc.mjs';
import {infoURL,usdc} from '../scripts/v1-network.mjs';
import {limitedJSON} from '../lib/limits.mjs';

const json=file=>JSON.parse(readFileSync(file,'utf8'));
const profile=json('dist/zro-998/profile.json');
const proof=json('releases/zro-998.json');
const {engine,factory,reader,owner,provider,treasury}=proof;
const abi=new Interface(profile.engine.abi);
const coder=AbiCoder.defaultAbiCoder();
const writer='0x3333333333333333333333333333333333333333';
const writerAbi=new Interface(['event RawAction(address indexed user,bytes data)']);
const token=new Interface(['event Transfer(address indexed from,address indexed to,uint256 value)',
  'event Approval(address indexed owner,address indexed spender,uint256 value)',
  'function allowance(address,address) view returns (uint256)']);
const walletAbi=new Interface([
  'event HedgeWalletCreated(address indexed owner,address indexed wallet,uint256 index,uint256 feeLimitE6)',
  'event WithdrawalSubmitted(uint64 indexed id,uint64 coreBlock,uint64 amountE6,bool fromSpot)',
  'event WithdrawalAcknowledged(uint64 indexed id,uint64 coreBlock)',
  'event CloseSubmitted(uint64 indexed number,uint64 sizeE8,uint64 limitE8)'
]);
const e8=value=>parseUnits(value,8);
const e6=value=>parseUnits(value,6);
async function rpc(method,params) {
  for(let i=0;;i++){
    try {return await testnetRpc(method,params);}
    catch(err){
      if(err.code!=='RPC_LIMIT'||i>=5)throw err;
      await new Promise(resolve=>setTimeout(resolve,15000));
    }
  }
}
const info=(type,user,params={})=>fetch(infoURL,{
  method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
  headers:{'Content-Type':'application/json'},body:JSON.stringify({type,user,...params})
}).then(response=>limitedJSON(response));
async function view(to,iface,fn,args=[]) {
  const result=await rpc('eth_call',[{to,data:iface.encodeFunctionData(fn,args)},'latest']);
  return iface.decodeFunctionResult(fn,result)[0];
}
const checked=new Set();
async function receipt(hash,from,to) {
  assert(!checked.has(hash));
  const r=await rpc('eth_getTransactionReceipt',[hash]);
  assert.equal(r.status,'0x1');
  assert.equal(r.transactionHash,hash);
  assert.equal(getAddress(r.from),from);
  assert.equal(r.to===null?null:getAddress(r.to),to);
  checked.add(hash);
  return r;
}
function event(r,address,iface,name) {
  const logs=r.logs.filter(l=>getAddress(l.address)===address&&l.topics[0]===iface.getEvent(name).topicHash);
  assert.equal(logs.length,1,name);
  return iface.parseLog(logs[0]).args;
}

assert.equal(profile.chainId,998);
assert.equal(proof.chainId,998);
assert.equal(await rpc('eth_chainId',[]),'0x3e6');
assert.equal(new Set([owner,provider,treasury].map(getAddress)).size,3);
for(const [key,address,args] of [['feed',reader,[]],['engine',engine,[998,reader,owner,treasury]]]){
  const hash=proof.deployments[key];
  const r=await receipt(hash,owner,null);
  assert.equal(getAddress(r.contractAddress),address);
  const a=profile[key];
  const init=await new ContractFactory(a.abi,a.bytecode).getDeployTransaction(...args);
  const tx=await rpc('eth_getTransactionByHash',[hash]);
  assert.equal(tx.blockHash,r.blockHash);
  assert.equal(keccak256(tx.input),keccak256(init.data));
  const bytes=getBytes(await rpc('eth_getCode',[address,'latest']));
  for(const {start,length} of Object.values(a.immutableReferences).flat())bytes.fill(0,start,start+length);
  assert.equal(keccak256(bytes),keccak256(a.runtime));
}
assert.equal(await view(engine,abi,'boundary'),factory);
assert.equal(await view(engine,abi,'reader'),reader);
assert.equal(await view(engine,abi,'feeToken'),usdc);
assert.equal(await view(engine,abi,'treasury'),treasury);
const history=address=>info('userNonFundingLedgerUpdates',address,{startTime:proof.startTime});
const ownerLedger=await history(owner);
for(const side of ['long','short']){
  const {wallet,id,intent,transactions,core}=proof[side];
  const long=side==='long';
  const tx={};
  for(const name of ['Create','Approve','Reg','Execute','Close1','Settle','Release',
    'OwnerClaim','ProtocolClaim','ProviderClaim','Out','Ack']){
    const from=['Execute','Settle','ProviderClaim'].includes(name)?provider:name==='ProtocolClaim'?treasury:owner;
    const to=['Close1','Out','Ack'].includes(name)?wallet:name==='Create'?factory:name==='Approve'?usdc:engine;
    tx[name]=await receipt(transactions[name],from,to);
  }
  const created=event(tx.Create,factory,walletAbi,'HedgeWalletCreated');
  assert.equal(created.owner,owner);
  assert.equal(created.wallet,wallet);
  const approved=event(tx.Approve,usdc,token,'Approval');
  assert.equal(approved.owner,owner);
  assert.equal(approved.spender,engine);
  assert.equal(approved.value,7500n);
  const reg=event(tx.Reg,engine,abi,'StrategyRegistered');
  assert.equal(reg.id,id);
  assert.equal(reg.owner,owner);
  const [strategy]=coder.decode([abi.getFunction('register').inputs[0]],reg.encodedStrategy);
  assert.equal(strategy.owner,owner);
  assert.equal(strategy.initialTrigger,provider);
  assert.equal(strategy.stages.length,1);
  const {conditions,actions}=strategy.stages[0];
  assert.deepEqual(conditions.map(c=>[...c]),[
    [0n,2n,0n,true,e8('0.65')],[1n,2n,0n,false,e8('0.8')],[1n,2n,3n,false,e8('0.5')]
  ]);
  assert.equal(actions.length,1);
  const action=actions[0];
  assert.equal(action.asset,2n);
  assert.equal(action.ratio,long?1n:0n);
  assert.equal(action.hedge,wallet);
  assert.equal(action.leverage,10n);
  assert.equal(action.maxUsd,e8('15'));
  const order=event(tx.Execute,engine,abi,'Requested');
  assert.equal(order.intent,intent);
  assert.equal(order.id,id);
  assert.equal(order.size,e8('16'));
  assert.equal(event(tx.Execute,engine,abi,'TriggerBound').trigger,provider);
  const held=event(tx.Execute,usdc,token,'Transfer');
  assert.equal(held.from,owner);
  assert.equal(held.to,engine);
  assert.equal(held.value,approved.value);
  const close=event(tx.Close1,wallet,walletAbi,'CloseSubmitted');
  for(const [r,closing] of [[tx.Execute,false],[tx.Close1,true]]) {
    const raw=event(r,writer,writerAbi,'RawAction');
    assert.equal(raw.user,wallet);
    assert.equal(raw.data.slice(0,10),'0x01000001');
    const fields=coder.decode(['uint32','bool','uint64','uint64','bool','uint8','uint128'],
      '0x'+raw.data.slice(10));
    assert.deepEqual([...fields],[32n,long!==closing,closing?close.limitE8:order.limit,
      order.size,closing,3n,closing?0n:BigInt(intent)%(2n**128n)]);
  }
  const [fills,orders,state,ledger]=await Promise.all([info('userFills',wallet),info('openOrders',wallet),
    info('clearinghouseState',wallet),history(wallet)]);
  assert.equal(orders.length,0);
  assert.equal(state.assetPositions.length,0);
  assert.equal(e6(state.withdrawable),0n);
  let notional=0n;
  let cash=3000000n;
  for(const [phase,hashes] of [['Open',core.open],['Close',core.close]]){
    const matches=fills.filter(x=>hashes.includes(x.hash));
    assert.deepEqual(matches.map(x=>x.hash),hashes);
    let size=0n;
    for(const x of matches){
      assert.equal(x.coin,'ZRO');
      assert.equal(x.dir,phase+(long?' Long':' Short'));
      assert.equal(x.feeToken,'USDC');
      cash+=e6(x.closedPnl)-e6(x.fee);
      size+=e8(x.sz);
      if(phase==='Open'){
        assert.equal(BigInt(x.cloid),BigInt(intent)%(2n**128n));
        notional+=e8(x.px)*e8(x.sz)/100000000n;
      }
    }
    assert.equal(size,order.size);
  }
  assert.equal(close.sizeE8,order.size);
  const settled=event(tx.Settle,engine,abi,'Settled');
  assert.equal(settled.intent,intent);
  assert.equal(settled.actual,order.size);
  assert.equal(settled.notionalUsd,notional);
  const protocol=notional*350n/100000000n, reward=notional*150n/100000000n;
  for(const [name,to,value] of [['OwnerClaim',owner,held.value-protocol-reward],
    ['ProtocolClaim',treasury,protocol],['ProviderClaim',provider,reward]]){
    const paid=event(tx[name],usdc,token,'Transfer');
    assert.equal(paid.from,engine);
    assert.equal(paid.to,to);
    assert.equal(paid.value,value);
  }
  assert.equal(event(tx.Release,engine,abi,'Released').id,id);
  const out=event(tx.Out,wallet,walletAbi,'WithdrawalSubmitted');
  assert.equal(out.fromSpot,false);
  assert.equal(out.amountE6,cash);
  assert.equal(event(tx.Ack,wallet,walletAbi,'WithdrawalAcknowledged').id,out.id);
  const [deposit,withdraw]=[core.deposit,core.withdraw].map(hash=>{
    assert(ownerLedger.some(x=>x.hash===hash));
    return ledger.find(x=>x.hash===hash).delta;
  });
  assert.equal(getAddress(deposit.user),owner);
  assert.equal(getAddress(deposit.destination),wallet);
  assert.equal(e6(deposit.usdc),4000000n);
  assert.equal(e6(deposit.fee),1000000n);
  assert.equal(getAddress(withdraw.user),wallet);
  assert.equal(getAddress(withdraw.destination),owner);
  assert.equal(e6(withdraw.amount),cash);
  console.log(side,'USDC notional',formatUnits(notional,8),'protocol',formatUnits(protocol,6),
    'provider',formatUnits(reward,6),'returned',formatUnits(cash,6));
}
assert.equal(await view(usdc,token,'allowance',[owner,engine]),0n);
assert.equal(await view(engine,abi,'reserved',[owner]),ZeroHash);
for(const a of [owner,provider,treasury])assert.equal(await view(engine,abi,'claimable',[a]),0n);
console.log('998 ZRO verified',checked.size,'receipts, both positions closed');
