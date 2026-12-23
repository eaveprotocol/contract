// Public read-only replay. Never accepts a key, network, RPC URL or transaction data.
import assert from 'node:assert/strict';
import {getAddress, Interface, parseUnits, toBeHex} from 'ethers';
import {releaseRpc,verifyBuild} from '../scripts/v1-deployment.mjs';
import {limitedJSON} from '../lib/limits.mjs';
import input from '../releases/v1-998-72740804.json' with {type:'json'};
import evidence from '../releases/v1-998-evidence.json' with {type:'json'};
import {publishedV1} from './published-998.mjs';

const {provider,rows,startTime}=evidence;
const {administrator:owner,treasury}=input;
const rpc=releaseRpc(998);
assert.equal(input.chainId,998);
assert.equal(evidence.chainId,998);
assert.equal(new Set([owner,provider,treasury].map(getAddress)).size,3);
const published=publishedV1();
const {base:contracts,margin}=published;
const deployment=await verifyBuild(input,rpc,published,published.pins);
assert.deepEqual(deployment,evidence.deployment);
console.log('998 · five creations verified');

async function info(type,user,params={}) {
  return limitedJSON(await fetch('https://api.hyperliquid-testnet.xyz/info',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/json'},body:JSON.stringify({type,user,...params})
  }));
}

const spot=new Interface(contracts.EavefiSpotFactory.abi);
const gateway=new Interface(margin.EavefiHedgeFactoryV1.abi);
const walletAbi=new Interface([
  'event WalletCreated(address indexed owner,address indexed wallet)',
  'event WithdrawalSubmitted(uint64 indexed id,uint64 coreBlock,uint64 amountE6,bool fromSpot)',
  'event WithdrawalAcknowledged(uint64 indexed id,uint64 coreBlock)'
]);
const transfer=new Interface(['event Approval(address indexed owner,address indexed spender,uint256 value)']);
const usdc='0x2B3370eE501B4a559b57D449569354196457D8Ab';
const seen=new Set();
const units=value=>parseUnits(value,8);
for(const key of ['Wallet','Buy','Sell','Rest','hedge','perp']) {
  const entry=rows[key];
  const user=entry.wallet;
  const isSpot=['Buy','Sell','Rest'].includes(key);
  const receipts={};
  for(const [label,hash] of Object.entries(entry.transactions)) {
    assert(!seen.has(hash));
    seen.add(hash);
    const r=await rpc('eth_getTransactionReceipt',[hash]);
    assert.equal(r.transactionHash,hash);
    assert.equal(r.status,'0x1');
    const relay=isSpot && /^(Place|Cancel|Settle|Pay[12]|Ack[12])$/.test(label);
    assert.equal(getAddress(r.from),relay?provider:owner);
    receipts[label]=r;
  }
  function event(label,address,abi,name) {
    const r=receipts[label];
    assert.equal(getAddress(r.to),address);
    const logs=r.logs.filter(l=>getAddress(l.address)===address && l.topics[0]===abi.getEvent(name).topicHash);
    assert.equal(logs.length,1,label+' '+name);
    return abi.parseLog(logs[0]).args;
  }
  const ledger=await info('userNonFundingLedgerUpdates',user,{startTime});
  const deltas=entry.ledger.map(hash=>{
    const x=ledger.find(l=>l.hash===hash);
    assert(x,'Missing Core transfer '+hash);
    return x.delta;
  });
  const [deposit,...withdrawals]=deltas;
  assert.equal(getAddress(deposit.user),owner);
  assert.equal(getAddress(deposit.destination),user);
  assert.equal(units(deposit.fee),100000000n);
  for(const d of withdrawals)assert.equal(getAddress(d.user),user);
  assert.equal((await info('openOrders',user)).length,0);
  if (isSpot) {
    const log=(label,name)=>event(label,deployment.spot.factory,spot,name);
    const registered=log('Reg','Registered');
    const placed=log('Place','Placed');
    const settled=log('Settle','Settled');
    assert.equal(registered.wallet,user);
    assert.equal(registered.owner,owner);
    assert.equal(registered.policy.trigger,key==='Sell'?toBeHex(0,20):provider);
    assert.equal(placed.id,registered.id);
    assert.equal(settled.id,registered.id);
    const buy=key==='Buy', rest=key==='Rest';
    const token=buy?0n:1105n;
    assert.equal(settled.token,token);
    assert.equal(placed.buy,buy);
    const fills=await info('userFills',user);
    assert.deepEqual(fills.map(x=>x.hash),entry.fills);
    let size=0n,usd=0n;
    for (const fill of fills) {
      assert.equal(fill.coin,'@1035');
      assert.equal(BigInt(fill.cloid),placed.cloid);
      assert.equal(fill.side,buy?'B':'A');
      size+=units(fill.sz);
      usd+=units(fill.sz)*units(fill.px)/100000000n;
    }
    if(rest) {
      assert.equal(log('Cancel','CancelRequested').cloid,placed.cloid);
      assert.equal(size,0n);
      assert(BigInt(receipts.Cancel.blockNumber)<BigInt(receipts.Settle.blockNumber));
    } else {
      assert(size>0n && size===placed.size);
    }
    assert.equal(size,settled.size);
    if(buy)assert.equal(usd,settled.usd);
    const basis=buy?usd:size;
    assert.equal(settled.protocol,basis*350n/1000000n);
    assert.equal(settled.reward,basis*150n/1000000n);
    const sent=Object.keys(receipts).filter(label=>/^(Pay[12]|Return(0|1105))$/.test(label));
    assert.equal(sent.length,withdrawals.length);
    let paid=0n;
    for(const label of sent) {
      const transfer=log(label,'Sent');
      const ack=log(label.startsWith('Pay')?'Ack'+label.at(-1):label+'Ack','Debited');
      const i=Number(transfer.part);
      assert.equal(transfer.id,registered.id);
      assert.equal(transfer.to,[null,treasury,provider,owner][i]);
      for(const field of ['id','token','part','amount'])assert.equal(ack[field],transfer[field]);
      if(i!==3) {
        assert.equal(transfer.token,token);
        assert.equal(transfer.amount,i===1?settled.protocol:settled.reward);
        paid+=transfer.amount;
      }
      assert(withdrawals.some(d=>getAddress(d.destination)===transfer.to &&
        d.token===(transfer.token===0n?'USDC':'HYPE') && units(d.amount)===transfer.amount));
    }
    assert.equal(paid,settled.protocol+settled.reward);
    const state=await info('spotClearinghouseState',user);
    assert(state.balances.every(b=>units(b.total)===0n));
    console.log(key,'size E8',size,'protocol E8',settled.protocol,'provider E8',settled.reward);
    continue;
  }
  const standalone=key==='Wallet';
  const child=standalone?event('Create',deployment.wallet,walletAbi,'WalletCreated'):
    event('Create',deployment[key].factory,gateway,'HedgeWalletCreated');
  assert.equal(child.owner,owner);
  assert.equal(child.wallet,user);
  const request=event('Out',user,walletAbi,'WithdrawalSubmitted');
  assert.equal(event('Ack',user,walletAbi,'WithdrawalAcknowledged').id,request.id);
  assert.equal(withdrawals.length,1);
  assert.equal(getAddress(withdrawals[0].destination),owner);
  assert.equal(units(withdrawals[0].amount),request.amountE6*100n);
  assert.equal(units(deposit.usdc)-units(deposit.fee),request.amountE6*100n);
  const state=await info('clearinghouseState',user);
  assert.equal(state.assetPositions.length,0);
  assert.equal(units(state.withdrawable),0n);
  if(!standalone) {
    const {engine}=deployment[key];
    const abi=new Interface(margin[key==='hedge'?'EavefiCoreHedgeV1':'EavefiPerpV1'].abi);
    const reg=event('Reg',engine,abi,'StrategyRegistered');
    assert.equal(reg.owner,owner);
    assert.equal(reg.id,entry.simulation.id);
    assert.equal(event('Cancel',engine,abi,'StrategyCancelled').id,reg.id);
    for(const label of ['Approve','Revoke']) {
      const approval=event(label,usdc,transfer,'Approval');
      assert.equal(approval.owner,owner);
      assert.equal(approval.spender,engine);
      assert.equal(approval.value,label==='Approve'?22500n:0n);
    }
    const read=async (to,data)=>BigInt(await rpc('eth_call',[{to,data},'latest']));
    assert.equal(await read(engine,abi.encodeFunctionData('reserved',[owner])),0n);
    const token=new Interface(['function allowance(address,address) view returns(uint256)']);
    assert.equal(await read(usdc,token.encodeFunctionData('allowance',[owner,engine])),0n);
  }
  console.log(key,'withdrawn USDC E6',request.amountE6);
}
console.log('Verified',seen.size,'execution receipts. Margin simulation is observational only.');
