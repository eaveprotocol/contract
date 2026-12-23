// Chain 998 eth_call only. No persistent orders, real wallet keys or balance changes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AbiCoder, ContractFactory, Interface, Wallet, concat, formatUnits, getCreate2Address,
  keccak256, parseUnits } from 'ethers';
import solc from 'solc';
import { testnetRpc } from '../scripts/v1-rpc.mjs';
import { pairPlan } from '../scripts/v1-hedge.mjs';
import { pairWire } from '../scripts/v1-spot-pair.mjs';

const legacyEngine = '0x1631CE5c38b81D5c465Fd66890B338d6487BAc73';
const deployment = '0xe5c03db844ba68894096725cb2e0915a482864cced63a38423e44ebd5621c047';
const engine = '0xea7Ea7f8363A8Dad0A5f7cfD0cc635e442397C77';
const factory = '0x095B542EcfE4aE55616FA37777378Bb143590f73';
const token = '0x2B3370eE501B4a559b57D449569354196457D8Ab';
const probe = 'tests/SpotRoundTrip.sol';
const base = 'contracts/testnet/EavefiSpotV1.sol';
const spot = 'contracts/testnet/EavefiSpotPairV1.sol';
const signer = Wallet.createRandom();
const owner = signer.address;
const source = file => readFileSync(file,'utf8');
function replaceOnce(code, before, after) {
  assert.equal(code.split(before).length,2);
  return code.replace(before,after);
}

// Substitute only the external data inputs and clock in a test-only compilation.
// Point constructors at the transient reader and factory instead of deploying dependencies.
const result = JSON.parse(solc.compile(JSON.stringify({
  language:'Solidity', sources:{[probe]:{content:source(probe)}},
  settings:{viaIR:true, optimizer:{enabled:true,runs:200}, evmVersion:'cancun',
    outputSelection:{[probe]:{'*':['abi','evm.deployedBytecode.object']},
      [spot]:{'*':['abi','evm.bytecode.object']}}},
}),{import(name) {
  let contents = source(name.startsWith('@openzeppelin/') ? 'node_modules/'+name : name);
  if (name === spot) {
    contents = replaceOnce(contents, 'IEaveRead(READER), new EavefiSpotPairFactoryV1(msg.sender, protocolTreasury)',
      `IEaveRead(${owner}), IEavefiBoundary(${factory})`);
  }
  if (name === base) {
    contents = replaceOnce(contents, '(ok, raw) = endpoint.staticcall{gas: 300_000}(args);',
      `(ok, raw) = address(${owner}).staticcall(abi.encodeWithSignature("core(address,bytes)", endpoint, args));
       if (ok) raw = abi.decode(raw, (bytes));`);
  }
  if (name === 'contracts/EavefiSequence.sol') {
    // eth_call runs in a single block. Model the elapsed second after confirmation.
    contents = replaceOnce(contents,'p.lastFill = uint64(block.timestamp);','p.lastFill = uint64(block.timestamp - 1);');
  }
  return {contents};
}}));
for (const issue of result.errors ?? []) if (issue.severity === 'error') throw Error(issue.formattedMessage);
const artifacts = result.contracts[spot];
const release = JSON.parse(source('dist/contracts.json'));
const readerAbi = release.EavefiSpotReadV1.abi;
const fixtures = result.contracts[probe];

async function rpc(method,params) {
  for (const delay of [15000,30000,60000,0]) {
    try { return await testnetRpc(method,params); }
    catch (err) {
      if (!delay || err.code !== 'RPC_LIMIT') throw err;
      await new Promise(resolve=>setTimeout(resolve,delay));
    }
  }
}
assert.equal(await rpc('eth_chainId',[]),'0x3e6');
const historical = '0x2596310f6a1C14B654BFbd7430716b61B75F01c4';
const intent = '0x25ac7c6390eb8ed1acc7f1f5ff5a1a26b61ef6ceeb9aa2e88eed7cfc41e1b6e7';
const response = await fetch('https://api.hyperliquid-testnet.xyz/info',{
  method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(15000),
  body:JSON.stringify({type:'userFills',user:historical}),
});
assert(response.ok);
const fill = (await response.json()).find(f => f.cloid === '0x'+intent.slice(-32));
assert(fill && fill.coin === '@1035' && fill.side === 'B' && fill.feeToken === 'HYPE');
const unit = 100000000n;
const e8 = x => parseUnits(x,8);
const qty = e8(fill.sz), paid = qty * e8(fill.px) / unit;
const net = qty - e8(fill.fee);
const lot = 1000000n;
const exitQty = net / lot * lot;
const ceil = (a,b) => (a+b-1n)/b;
const raw = ceil(paid * unit * 101n,qty * 100n);
let tick = 100n;
while (tick < unit && raw >= tick*100000n) tick *= 10n;
const target = ceil(raw,tick)*tick;
assert.equal(target,e8('135.33'));
assert.equal(exitQty,e8('0.11'));
const block = await rpc('eth_getBlockByNumber',['latest',false]);
async function read(to,iface,name,args) {
  const data = iface.encodeFunctionData(name,args);
  const output = await rpc('eth_call',[{to,data},block.number]);
  return iface.decodeFunctionResult(name,output);
}
const api = new Interface(artifacts.EavefiSpotPairV1.abi);
const tx = await rpc('eth_getTransactionByHash',[deployment]);
assert.equal(tx.input.slice(0,-64),release.EavefiSpotPairV1.bytecode);
assert.equal((await rpc('eth_getTransactionReceipt',[deployment])).contractAddress.toLowerCase(),engine.toLowerCase());
const gateway = new Interface(release.EavefiSpotPairFactoryV1.abi);
assert.equal((await read(engine,api,'boundary',[]))[0],factory);
assert.equal((await read(factory,gateway,'sequence',[]))[0],engine);
assert.equal((await read(factory,gateway,'takeProfitPrice',[paid,qty,100]))[0],target);
// The live buy was relayed by a separate testnet account without an owner confirmation.
const relayHash = '0x305ea1f09381e5aa0cd42ba952f095c267c0ed27fb4957150cb1ef1b335bde74';
const liveIntent = '0x93245e0177b52ebeb840b32b7241344d18bd68c58eadedf5d1b1bd49895e2af9';
const child = '0x8dEe0A7eE79De911f01e55382dA6C693aA796096';
const relay = await rpc('eth_getTransactionReceipt',[relayHash]);
assert.equal(relay.status,'0x1');
assert.equal(relay.to.toLowerCase(),factory.toLowerCase());
const [childOwner] = await read(child,new Interface(release.EavefiSpotPairWalletV1.abi),'owner',[]);
assert.notEqual(relay.from.toLowerCase(),childOwner.toLowerCase());
const events = relay.logs.filter(l=>l.address.toLowerCase()===factory.toLowerCase()).map(l=>gateway.parseLog(l));
const settled = events.find(e=>e?.name==='CoreSettled').args;
assert.equal(settled.intent,liveIntent);
assert.equal(settled.caller.toLowerCase(),relay.from.toLowerCase());
assert.equal(settled.size,qty);
assert.equal(settled.usd,paid);
const armed = events.find(e=>e?.name==='ExitArmed').args;
assert.equal(armed.wallet.toLowerCase(),child.toLowerCase());
assert.equal(armed.targetPrice,target);
assert.equal(armed.size,exitQty);
const recorded = await read(engine,api,'receipts',[liveIntent]);
assert(recorded.settled && recorded.actual===qty && recorded.notionalUsd===paid);
assert.equal(recorded[0],armed.id);
const receipt = await read(legacyEngine,api,'receipts',[intent]);
assert(receipt.settled && receipt.actual === qty && receipt.notionalUsd === paid);
const [reader] = await read(engine,api,'reader',[]);
const [market] = await read(reader,new Interface(readerAbi),'readFor',[historical,[0,0,19,0]]);
const live = market.markets[2].bid;
assert(live>0n);
const fmt = n => formatUnits(n,8);
console.log({block:Number(block.number), historicalBuy:fill.px, net:fmt(net), sell:fmt(exitQty),
  remaining:fmt(net-exitQty), raw:fmt(raw), target:fmt(target), liveBid:fmt(live), broadcast:false});

const coder = AbiCoder.defaultAbiCoder();
const init = a => '0x'+a.evm.bytecode.object;
const walletCode = keccak256(concat([init(artifacts.EavefiSpotPairWalletV1),coder.encode(['address'],[owner])]));
const wallet = getCreate2Address(factory,
  keccak256(coder.encode(['uint256','address','uint256'],[998,owner,1])),walletCode);
const at = Number(block.timestamp);
const order = (side,size,limitPrice) => ({kind:'then',asset:'HYPE',side,
  limits:{size,limitPrice,maxUsd:'18',slippage:'0.3'}});
const condition = value => ({kind:'if',asset:'HYPE',field:'bid',op:'ge',value});
const input = {owner,engine,initialTrigger:owner,at,nonce:'1',wallet,
  plan:{version:2,network:'testnet',expiry:at+1800,blocks:[
    condition('1'),order('buy',fill.sz,'135'),
    {kind:'if',asset:'HYPE',field:'gainPct',op:'ge',value:'1'},
    {kind:'then',asset:'HYPE',side:'sell',limits:{maxUsd:'18'}},
  ]}};
assert.throws(()=>pairPlan({...input,hedges:[wallet,wallet]},at));
for (const value of ['0','-1','100.01','1.001']) {
  const wrong = structuredClone(input);
  wrong.plan.blocks[2].value = value;
  assert.throws(()=>pairPlan(wrong,at));
}
const {domain,types,message,id} = pairPlan(input,at);
assert.equal(message.stages.length,2);
const wire = pairWire(message);
// Verify both the deployed pair digest and the separation from legacy signatures.
assert.notEqual((await read(legacyEngine,api,'digest',[wire]))[0],id);
assert.equal((await read(engine,api,'digest',[wire]))[0],id);
assert.equal((await read(factory,gateway,'exitKey',[wallet]))[0],wire.stages[1].actions[0].hedge);
const altered = structuredClone(wire);
altered.stages[1].actions[0].floor = 50n;
assert.notEqual((await read(engine,api,'digest',[altered]))[0],id);
const sig = await signer.signTypedData(domain,types,message);

const fixture = new Interface(fixtures.SpotRoundTrip.abi);
const runtime = a => '0x'+a.evm.deployedBytecode.object;
const override = {
  [owner]:{code:runtime(fixtures.SpotRoundTrip)},
  [token]:{code:runtime(fixtures.SpotTestToken),state:{}},
};
async function install(name,to,from,args) {
  const a = artifacts[name];
  const tx = await new ContractFactory(a.abi,init(a)).getDeployTransaction(...args);
  const code = await rpc('eth_call',[{from,data:tx.data},block.number,override]);
  assert(code.length>2);
  // Keep the live factory treasury. eth_call creation returns code without constructor storage.
  override[to] = {code};
}
await install('EavefiSpotPairFactoryV1',factory,engine,[owner,historical]);
await install('EavefiSpotPairV1',engine,historical,[historical]);
const digest = await rpc('eth_call',[{to:engine,data:api.encodeFunctionData('digest',[wire])},block.number,override]);
assert.equal(digest,id);
// One signature must follow actual entry VWAP, with no fixed target or separate HYPE funding.
const better = e8('130') * qty / unit;
for (const [label,bid,entryUsd,expected,allowed,previous=0n,withdraw=false] of [
  ['live bid',live,paid,target,live>=target],
  ['below target',target-tick,paid,target,false],
  ['at target',target,paid,target,true],
  ['above target, existing inventory',target+tick,paid,target,true,e8('10')],
  ['withdrawn',target,paid,target,false,0n,true],
  ['better buy, below revised target',e8('131.29'),better,e8('131.30'),false],
  ['better buy, revised target',e8('131.30'),better,e8('131.30'),true],
]) {
  const data = fixture.encodeFunctionData('run',[wire,sig,entryUsd,net,bid,expected,previous,withdraw]);
  const rawResult = await rpc('eth_call',[{from:historical,to:owner,data},block.number,override]);
  const [sent,size,limit] = fixture.decodeFunctionResult('run',rawResult);
  assert.equal(sent,allowed);
  assert.equal(size,allowed ? exitQty : 0n);
  assert.equal(limit,allowed ? bid : 0n);
  console.log(label,{bid:fmt(bid),target:fmt(expected),simulatedSubmission:sent,limit:fmt(limit)});
}
