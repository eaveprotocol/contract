import assert from 'node:assert/strict';
import { ContractFactory, Interface, Wallet, keccak256, zeroPadValue, toBeHex } from 'ethers';
import { testnetRpc as rpc } from '../scripts/v1-rpc.mjs';
import { publishedContracts } from './published-998.mjs';
import { unifiedSources } from './published-unified/sources.mjs';
import { action, factoryABI, strategyABI, walletABI, spotABI } from './published-unified/unified-client.mjs';

const contracts = publishedContracts(unifiedSources);
const reader = '0x958013415f2f9b53a7794D1be25693978287d26e';
const admin = '0x8AA81CCa514caAF9aC9167683d0218A11439fd52';
const treasury = '0x74A7d6307E42751F7965212e4d6011b77EeF5258';
assert.equal(await rpc('eth_chainId', []), '0x3e6');
const b = await rpc('eth_blockNumber', []);
assert.equal(
  keccak256(await rpc('eth_getCode', [reader, b])),
  '0x63b1937b5ac12cd38f00265fb1c09d4c5e14aff602523e254a99cd4f54b5c360',
);
for (const [abi, name] of [
  [factoryABI, 'EavefiStrategyFactory'],
  [strategyABI, 'EavefiStrategy'],
  [walletABI, 'EavefiHedgeWalletV1'],
  [spotABI, 'UnifiedSpot'],
]) {
  const published = new Interface(contracts[name].abi);
  abi.forEachFunction((f) => {
    const declared = published.getFunction(f.name);
    assert.equal(f.selector, declared.selector);
    assert.deepEqual(
      f.outputs.map((o) => o.format()),
      declared.outputs.map((o) => o.format()),
      name + '.' + f.name,
    );
  });
  abi.forEachEvent((e) => assert.equal(e.topicHash, published.getEvent(e.name).topicHash));
}
async function simulate(name, from, args, overrides = {}) {
  const a = contracts[name];
  const tx = { ...(await new ContractFactory(a.abi, a.bytecode).getDeployTransaction(...args)), from };
  assert(tx.data.length / 2 - 1 <= 49152);
  const deployed = await rpc('eth_call', [tx, b, overrides]);
  const raw = Buffer.from(deployed.slice(2), 'hex');
  for (const { start, length } of Object.values(a.immutableReferences).flat()) raw.fill(0, start, start + length);
  assert.equal(keccak256(raw), keccak256(a.runtime));
  console.log(Number(b), name, 'creation', tx.data.length / 2 - 1, 'runtime', raw.length);
  return deployed;
}
const root = Wallet.createRandom().address;
const setup = {
  [root]: { code: await simulate('EavefiStrategyFactory', admin, [998, reader, admin, treasury]), state: {} },
};
await assert.rejects(
  simulate('EavefiStrategyFactory', admin, [999, reader, admin, treasury]),
  (e) => e.code !== 'RPC_LIMIT' && !e.code?.startsWith('ERR_ASSERT'),
);
const template = await rpc('eth_call', [
  { to: root, data: factoryABI.encodeFunctionData('implementation') },
  b,
  setup,
]);
const implementation = factoryABI.decodeFunctionResult('implementation', template)[0];
setup[implementation] = { code: await simulate('EavefiStrategy', root, []), state: {} };
for (const name of ['UnifiedSpot', 'UnifiedMargin']) {
  const address = Wallet.createRandom().address;
  const treasurySlot = toBeHex(6, 32);
  setup[root].state[treasurySlot] = zeroPadValue(treasury, 32);
  const result = await rpc('eth_call', [{ to: root, data: factoryABI.encodeFunctionData('treasury') }, b, setup]);
  assert.equal(factoryABI.decodeFunctionResult('treasury', result)[0], treasury);
  setup[address] = { code: await simulate(name, Wallet.createRandom().address, [root], setup), state: {} };
}

// Real reader and real spot book on the same testnet snapshot. No order is sent.
const [spot, margin] = Object.keys(setup).slice(-2);
const market = Wallet.createRandom().address;
setup[root].state[toBeHex(4, 32)] = zeroPadValue(spot, 32);
setup[root].state[toBeHex(5, 32)] = zeroPadValue(margin, 32);
setup[spot].state[toBeHex(0, 32)] = zeroPadValue(market, 32);
setup[market] = {
  code: await simulate('EavefiSpotMarket', spot, [root, treasury], setup),
  state: { [toBeHex(0, 32)]: zeroPadValue(root, 32) },
};
const feed = new Interface(contracts.HyperEVMRead.abi);
const [frame] = feed.decodeFunctionResult(
  'readFor',
  await rpc('eth_call', [{ to: reader, data: feed.encodeFunctionData('readFor', [admin, [1, 0, 17, 0]]) }, b]),
);
const venue = new Interface(contracts.UnifiedSpot.abi);
const [bid, ask] = venue.decodeFunctionResult(
  'book',
  await rpc('eth_call', [{ to: spot, data: venue.encodeFunctionData('book') }, b, setup]),
);
assert(
  frame.sequence > 0n &&
    frame.markets[0].mark > 0n &&
    frame.markets[2].ask > frame.markets[2].bid &&
    bid > 0n &&
    ask > bid,
);
console.log('998 L1Read BTC mark + HYPE perp and spot books', String(frame.sequence));

// Exercise the provider against the exact constructor runtimes above. This
// fixture emulates events and child calls, never a deployed trading account.
const { createFactoryTrigger } = await import('./vendor/eavefi-trigger.mjs');
const { unifiedPins } = await import('./published-unified/unified-pins.mjs');
const pins = unifiedPins(contracts),
  Q = pins.EavefiStrategy,
  S = pins.UnifiedSpot,
  F = pins.EavefiStrategyFactory;
const lower = (x) => x.toLowerCase();
const code = Object.fromEntries(Object.entries(setup).map(([k, v]) => [lower(k), v.code]));
code[lower(reader)] = await rpc('eth_getCode', [reader, b]);
const word = (n) => toBeHex(n, 32);
const child = lower(Wallet.createRandom().address);
code[child] = '0x363d3d373d3d3d363d73' + lower(implementation).slice(2) + '5af43d82803e903d91602b57fd5bf3';
const calls = {};
for (const [address, selectors] of [
  [root, [F.implementation, F.reader, F.spot, F.margin, F.deploymentBlock]],
  [implementation, [Q.registry]],
  [spot, [S.registry, S.market]],
  [market, [pins.EavefiSpotMarket.owner]],
  [margin, [pins.UnifiedMargin.registry, pins.UnifiedMargin.feeToken, pins.UnifiedMargin.feePayer]],
]) {
  for (const data of selectors)
    calls[lower(address) + data] = await rpc('eth_call', [{ to: address, data }, b, setup]);
}
const start = Number(calls[lower(root) + F.deploymentBlock]);
let anchor = word(9);
let state = 1,
  head = start,
  rev = 1,
  intent = word(100);
// Emulate 100 live plans, with exactly one price match at the end.
// Quotes use one actual eth_call against the 998 reader and spot precompile.
let outage=false,batch=false,allMatch=false,quotes=0,simulations=0,plans=0,estimatedGas=600000,priceMoved=false;
const others=Array.from({length:99},(_,i)=>toBeHex(100000+i,20));
for(const entry of others)code[entry]=code[child];
const planData=(match)=>strategyABI.encodeFunctionResult('plan',[{
  expiry:Math.floor(Date.now()/1000)+3600,trigger:admin,
  stages:[{conditions:[
    {join:0,asset:0,field:0,above:true,value:1},
    {join:1,asset:2,field:5,above:false,value:200e8},
    {join:1,asset:1,field:1,above:match,value:1}
  ],actions:[action('spotBuy',{budget:1500750000,limit:150e8,gtc:true,cancelBid:200e8,cancelAbove:true})]}]
}]);
const fake = async (method, [arg] = []) => {
  if(method==='eth_estimateGas')return '0x'+estimatedGas.toString(16);
  if (method === 'eth_chainId') return '0x3e6';
  if (method === 'eth_getCode') return code[lower(arg)];
  if (method === 'eth_getBlockByNumber')
    return {
      hash: anchor,
      number: '0x' + head.toString(16),
      timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16),
    };
  if (method === 'eth_getLogs') {
    assert.deepEqual(arg.address, [lower(root), lower(spot)]);
    assert.deepEqual(arg.topics, [[pins.changed, pins.reserved]]);
    return [
      ...(batch?others.map((entry,i)=>({address:root,topics:[pins.changed,zeroPadValue(entry,32),word(1000+i)],data:word(1)+'0'.repeat(192)})):[]),
      {
        address: root,
        topics: [pins.changed, zeroPadValue(child, 32), word(rev)],
        data: word(state) + '0'.repeat(192),
      },
    ];
  }
  assert.equal(method, 'eth_call');
  const { to, data } = arg;
  if(!to){
    assert(data.startsWith(pins.quote));
    quotes++;
    if(outage)throw Error("Quote unavailable");
    return rpc('eth_call',[arg,'latest',setup]);
  }
  if(others.includes(to)){
    if(data===Q.id)return word(1000+others.indexOf(to));
    if(data===Q.plan){plans++;return planData(allMatch);}
    if(allMatch && data===Q.nextIntent)return intent;
    if(allMatch && data===Q.execute+intent.slice(2))return '0x';
    assert.fail('Unmatched strategy reached simulation');
  }
  if(allMatch && to===lower(root) && data.startsWith(F.ownerOf))return zeroPadValue(admin,32);
  if (to === lower(root) && data === F.ownerOf + zeroPadValue(child, 32).slice(2)) return zeroPadValue(admin, 32);
  if (to === child) {
    if (data === Q.id) return word(rev);
    if(data===Q.plan){plans++;return planData(true);}
    if (data === Q.pending || data === Q.nextIntent) return intent;
    if (data === Q.cursor || data === Q.isSpot + word(0).slice(2)) return word(0);
    if (data === Q.execute + intent.slice(2)) {
      simulations++;
      if(priceMoved)throw Error('Price moved');
      return '0x';
    }
    if (data === Q.reconcile + intent.slice(2)) return word(1);
  }
  assert(calls[lower(to) + data]);
  return calls[lower(to) + data];
};
const { inspectDeployment } = await import('./published-unified/unified-client.mjs');
const adapter = {
  request: ({ method, params }) =>
    method === 'eth_blockNumber' ? Promise.resolve('0x' + head.toString(16)) : fake(method, params),
};
assert.equal((await inspectDeployment(adapter, lower(root), pins)).impl, implementation);
const kit = createFactoryTrigger(fake, { factory: root, caller: admin, fromBlock: start, candidate: 'unified' });
// The fixture head is fixed while the real Core quote can roll over.
// Prove that an unverifiable frame produced no candidates, then poll again.
async function quotedTick(monitor) {
  for(let i=0;i<4;i++){
    const before=quotes;
    const result=await monitor.tick();
    assert.equal(quotes-before,1);
    if(result.summary.coreHeight!==null)return result;
    assert.equal(result.summary.checked,0);
    assert.equal(result.summary.matched,0);
    assert(result.results.every(x=>x.status==='quote-unavailable'));
  }
  assert.fail('No fresh 998 quote after four attempts');
}
batch=true;
const many=createFactoryTrigger(fake,{factory:root,caller:admin,fromBlock:start,candidate:'unified',maxGas:700000});
const page=await quotedTick(many);
assert.equal(page.summary.checked,100);
assert.equal(page.summary.matched,1);
assert.equal(page.results.filter(x=>x.status==='waiting-and').length,99);
assert.deepEqual([plans,simulations],[100,1]);
const winner=page.results.find(x=>x.status==='simulated');
assert.equal(winner.strategy,child);
assert.equal(winner.estimatedGas,600000);
let forwarded=0;
estimatedGas=700001;
await assert.rejects(many.dispatch(winner,()=>forwarded++));
assert.equal((await quotedTick(many)).results.at(-1).status,'gas-limit');
assert.equal(plans,100);
estimatedGas=600000;
const retry=(await quotedTick(many)).results.at(-1);
priceMoved=true;
await assert.rejects(many.dispatch(retry,()=>forwarded++),/Price moved/);
assert.equal(forwarded,0);
priceMoved=false;
allMatch=true;
const crowded=createFactoryTrigger(fake,{factory:root,caller:admin,fromBlock:start,candidate:'unified'});
const seen=new Set();
for(let i=0;i<2;i++) {
  if(i===1){
    outage=true;
    const missed=await crowded.tick();
    assert.equal(missed.summary.checked,0);
    assert.equal(missed.results.filter(x=>x.status==='quote-unavailable').length,100);
    outage=false;
  }
  const round=await quotedTick(crowded);
  assert.equal(round.summary.checked,100);
  assert.equal(round.summary.matched,100);
  assert.equal(round.results.filter(x=>x.status==='matched-queued').length,96);
  for(const item of round.results)if(item.status==='simulated')seen.add(item.strategy);
}
assert.equal(seen.size,8);
console.log('998 100 simultaneous matches across two live quotes, eight distinct simulations');
batch=false;
allMatch=false;
console.log('998',page.summary.coreHeight,'100 fixture plans, one live quote, one simulated match, gas and price guards');
const first = (await quotedTick(kit)).results[0];
assert.equal(first.operation, 'execute');
rev++;
await assert.rejects(
  kit.dispatch(first, () => assert.fail('stale dispatch')),
  /Stale strategy/,
);
head++;
const next = (await quotedTick(kit)).results[0];
await kit.dispatch(next, (tx) => assert.equal(tx.to, child));
assert.equal((await quotedTick(kit)).results[0].status, 'pending');
head++;
state = 2;
const settle = (await kit.tick()).results[0];
assert.equal(settle.operation, 'reconcile');
await kit.dispatch(settle, (tx) => assert.equal(tx.data, Q.reconcile + intent.slice(2)));
head++;
state = 5;
assert.equal((await kit.tick()).tracked, 0);
// Losing the second log page must leave the entire range uncommitted.
head=start+209;
let interrupt=true;
const ranges=[];
const paged=createFactoryTrigger(async(method,params)=>{
  if(method==='eth_getLogs'){
    const [{fromBlock,toBlock}]=params;
    ranges.push([Number(fromBlock)-start,Number(toBlock)-start]);
    if(interrupt && ranges.length===2)throw Error('RPC rate limited');
  }
  return fake(method,params);
},{factory:root,caller:admin,fromBlock:start,candidate:'unified'});
await assert.rejects(paged.tick({pages:10}),/rate limited/);
interrupt=false;
const restored=await paged.tick({pages:10});
assert.deepEqual(ranges,[[0,99],[100,199],[0,99],[100,199],[200,209]]);
assert.equal(restored.catchingUp,false);
assert.equal(restored.tracked,0);
anchor = word(10); // A reorg invalidates the cached module checks.
code[lower(margin)] = '0x6000';
await assert.rejects(inspectDeployment(adapter, lower(root), pins));
await assert.rejects(kit.tick());
console.log('Provider discovery, amendment, duplicate, reconciliation, cancellation, pin mismatch');
