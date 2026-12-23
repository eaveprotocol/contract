import {chain as networkId,chainHex,usdc} from './v1-network.mjs';
import {AbiCoder,Interface,TypedDataEncoder,ZeroHash,hexlify,randomBytes,toQuantity,verifyTypedData,zeroPadValue} from 'ethers';
import {types,perpTypes,perpMessage} from '../lib/policy.mjs';
import {orderCap} from '../lib/blocks.mjs';
import {snapshot,testnetRpc} from './v1-rpc.mjs';
import {checkV1Expiry} from './v1-expiry.mjs';
import {positions} from './v1-positions.mjs';

const tuple = name => '('+types[name].map(({type,name})=>{
  const nested = type.endsWith('[]') ? tuple(type.slice(0,-2))+'[]' : type;
  return nested+' '+name;
}).join(',')+')';
const strategyType = tuple('Strategy');
const engineAbi = new Interface([
  'event StrategyRegistered(bytes32 indexed id,address indexed owner,bytes encodedStrategy)',
  'function updateStrategy(bytes32 id,'+strategyType+' next,bytes signature) returns(bytes32)',
]);
const domain = engine => ({name:'Eave Sequence',version:'3',chainId:networkId,verifyingContract:engine});
const digest = (engine,message) => TypedDataEncoder.hash(domain(engine),types,message);
const check = (ok,message='Check registered strategy and contract.') => { if (!ok) throw Error(message); };

// Older engines did not store the event height. These public deployment hints
// only locate logs. Accept data only if it reproduces the on-chain strategy ID.
const hints = networkId===999?{}:{
  '0x70018b33d45cb6ee4696a5b2ece0ab60e65a867f':[72648663],
  '0xb01a7502e59aabea87fb6ab5bccec1f3a6b5980e':[72665161,72660119,72660107],
};

export async function readStrategy(page,wallet,blockHint) {
  const {owner,engine} = page;
  const {id,registered} = wallet.strategy;
  const blocks = registered ? [registered] : blockHint ? [blockHint] : hints[engine.toLowerCase()] || [];
  const topics = [engineAbi.getEvent('StrategyRegistered').topicHash,id,zeroPadValue(owner,32)];
  for (const block of blocks) {
    check(Number.isSafeInteger(block) && block>0 && block<=page.block);
    const height = toQuantity(block);
    const logs = await testnetRpc('eth_getLogs',[{address:engine,topics,fromBlock:height,toBlock:height}]);
    if (!logs.length) continue;
    const [log] = logs;
    check(logs.length===1 && !log.removed && Number(log.blockNumber)===block &&
      log.address.toLowerCase()===engine.toLowerCase());
    const event = engineAbi.parseLog(log);
    check(event.args.id===id && event.args.owner===owner);
    const [data] = AbiCoder.defaultAbiCoder().decode([strategyType],event.args.encodedStrategy);
    const message = {...data.toObject(),stages:data.stages.map(stage=>({
      conditions:stage.conditions.map(condition=>condition.toObject()),
      actions:stage.actions.map(action=>action.toObject()),
    }))};
    check(message.owner===owner && message.source===owner);
    if (page.directional) {
      const signed = perpMessage(message);
      check(TypedDataEncoder.hash(domain(engine),perpTypes,signed)===id);
      return {id,block,message:signed};
    }
    check(digest(engine,message)===id);
    return {id,block,message};
  }
  throw Error('Registration block missing.');
}

function location(message,address) {
  const matches = [];
  message.stages.forEach((stage,i)=>stage.actions.forEach((action,j)=>{
    if (action.hedge===address) matches.push({i,j});
  }));
  check(matches.length===1);
  return matches[0];
}

// Only change predicates of this stage, the selected order and the shared expiry.
// Preserve the original action identities, sequence, assets and Core leverage.
export function amend(page,wallet,policy,changes) {
  const current = page.active;
  check(current?.editable && current.id===wallet.strategy?.id && current.id===policy.id &&
    digest(page.engine,policy.message)===policy.id && wallet.intent===ZeroHash);
  const message = structuredClone(policy.message);
  const {i,j} = location(message,wallet.address);
  const stage = message.stages[i], order = stage.actions[j];
  check(changes.conditions.length===stage.conditions.length);
  stage.conditions.forEach((b,k)=>{
    const {above,value} = changes.conditions[k];
    check(typeof above==='boolean' && value>0n && value<=10n**16n &&
      (b.field!==3n || (!above && value<=200n*10n**8n)), 'Check condition value and comparison.');
    b.above=above;
    b.value=value;
  });
  const {maxSize,maxUsd,floor,ratio,slippageBps,budgetUsd,expiry} = changes;
  checkV1Expiry(expiry,Math.floor(Date.now()/1000));
  check([25n,50n,100n].includes(ratio) && maxSize>0n && maxSize%1000000n===0n &&
    maxUsd<=1000n*10n**8n && floor>0n && slippageBps>=0n && slippageBps<=100n && budgetUsd>=0n &&
    [maxSize,floor,budgetUsd].every(n=>n<2n**64n),'Check size, price, budget and slippage.');
  Object.assign(order,{maxSize,maxUsd,floor,ratio,slippageBps,budgetUsd});
  const total = message.stages.flatMap(s=>s.actions).filter(a=>a.asset===order.asset).reduce((v,a)=>v+a.ratio,0n);
  const cap = orderCap(maxUsd,budgetUsd,order.leverage);
  check(total<=100n && cap>=10n*10n**8n && cap*350n/100000000n+cap*150n/100000000n<=wallet.feeLimit,
    'Check total ratio of 100%, 10 USD minimum and contract fee cap.');
  message.expiry = BigInt(expiry);
  message.initialTrigger = current.trigger;
  message.nonce = BigInt(hexlify(randomBytes(32)));
  const nextId = digest(page.engine,message);
  return {method:'updateStrategy',wallet:wallet.address,id:current.id,nextId,message};
}

// Check again before the typed signature and once more before preparing the transaction.
export async function prepareAmendment(input,action,signature) {
  const page = await positions(input);
  const {owner,engine,active} = page;
  const [wallet] = page.wallets;
  const {message,id,nextId} = action;
  check(active?.editable && active.id===id && active.trigger===message.initialTrigger &&
    wallet?.address===action.wallet && wallet.strategy?.id===id && message.owner===owner &&
    message.source===owner && message.expiry>page.time && nextId===digest(engine,message));
  location(message,wallet.address);
  checkV1Expiry(Number(message.expiry),page.time);
  if (signature===undefined) return TypedDataEncoder.getPayload(domain(engine),types,message);
  check(verifyTypedData(domain(engine),types,message,signature)===owner);
  const tx = {from:owner,to:engine,data:engineAbi.encodeFunctionData('updateStrategy',[id,message,signature])};
  const head = await snapshot(owner);
  check(await head.call(tx)===nextId);
  head.checkFresh();
  return {...tx,chainId:chainHex,value:'0x0'};
}

// Compare the selected IF and all its ANDs against a single L1Read snapshot.
// Price predicates alone do not imply that the engine can submit an order.
const readerAbi = new Interface([
  'function reader() view returns(address)',
  'function readFor(address,uint8[4]) view returns(((uint64 mark,uint64 bid,int64 funding,uint64 availableSpot,uint8 sizeDecimals,bool fundingAvailable,bool spotAvailable,uint8 maxLeverage,uint64 ask)[4] markets,uint64 sequence,uint64 observed))',
]);
export async function inspectStage(page,stage) {
  const head=await snapshot(page.owner);
  const [reader]=await head.read(page.engine,readerAbi,'reader');
  const masks=[0,0,0,0];
  for (const b of stage.conditions) masks[b.asset]|=[1,2,4,16][b.field];
  const [book]=await head.read(reader,readerAbi,'readFor',[page.owner,masks]);
  head.checkFresh();
  const checks=stage.conditions.map(b=>{
    const m=book.markets[b.asset];
    if (b.field===3n) {
      check(m.ask>m.bid && m.bid>0n);
      const numerator=(m.ask-m.bid)*20000000000n;
      const sum=m.ask+m.bid;
      return {value:numerator/sum,met:numerator<=sum*b.value};
    }
    const value=[m.mark,m.bid,m.funding][b.field];
    check(b.field===2n ? m.fundingAvailable : value>0n);
    return {value,met:b.above ? value>=b.value : value<=b.value};
  });
  return {sequence:book.sequence,checks};
}

// Read owner resources separately. An unavailable balance must never hide wallet exits.
const feeAsset = usdc;
const feeAbi = new Interface([
  'function feeToken() view returns(address)', 'function decimals() view returns(uint8)',
  'function balanceOf(address) view returns(uint256)', 'function allowance(address,address) view returns(uint256)',
  'function claimable(address) view returns(uint256)', 'function approve(address,uint256) returns(bool)',
  'function claimRoyalty()',
]);

async function readFees(head, owner, engine) {
  const [token] = await head.read(engine, feeAbi, 'feeToken');
  check(token === feeAsset);
  const [[decimals], [allowance], [claimable]] = await Promise.all([
    head.read(token, feeAbi, 'decimals'),
    head.read(token, feeAbi, 'allowance', [owner, engine]),
    head.read(engine, feeAbi, 'claimable', [owner]),
  ]);
  check(decimals === 6n);
  return { token, allowance, claimable };
}

// The caller supplies a page returned by positions(). Signing always revalidates the release.
export async function funding({ owner, engine }) {
  const head = await snapshot(owner);
  const [fees, [balance], gas, [reader]] = await Promise.all([
    readFees(head, owner, engine),
    head.read(feeAsset, feeAbi, 'balanceOf', [owner]),
    testnetRpc('eth_getBalance', [owner, toQuantity(head.block)]),
    head.read(engine, readerAbi, 'reader'),
  ]);
  check(/^0x(0|[1-9a-f][0-9a-f]*)$/i.test(gas));
  // Historical readers may not support this field. Do not block revocation on a market read.
  let spot;
  try {
    const [book] = await head.read(reader, readerAbi, 'readFor', [owner, [0, 0, 8, 0]]);
    if (book.markets[2].spotAvailable) spot = book.markets[2].availableSpot;
  } catch { /* Display as unavailable. */ }
  head.checkFresh();
  return { ...fees, balance, gas: BigInt(gas), spot, block: head.block };
}

// Never accept a caller-supplied token, recipient, arbitrary calldata or positive approval.
export async function prepareFeeAction(input, action) {
  const { owner, engine } = await positions({ ...input, limit: 1 });
  check(action.engine === engine);
  const head = await snapshot(owner);
  const { token, allowance, claimable } = await readFees(head, owner, engine);
  const revoke = action.method === 'revokeAllowance';
  check(revoke || action.method === 'claimRoyalty');
  check(action.amount > 0n && action.amount === (revoke ? allowance : claimable));
  const tx = { from: owner, to: revoke ? token : engine,
    data: revoke ? feeAbi.encodeFunctionData('approve', [engine, 0n]) : feeAbi.encodeFunctionData('claimRoyalty') };
  const result = await head.call(tx);
  check(result === (revoke ? feeAbi.encodeFunctionResult('approve', [true]) : '0x'));
  head.checkFresh();
  return { ...tx, chainId: chainHex, value: '0x0' };
}
