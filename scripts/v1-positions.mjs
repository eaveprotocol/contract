import {chain as networkId,chainHex,perp as perpIndex} from './v1-network.mjs';
import { AbiCoder, Interface, ZeroAddress, ZeroHash, concat, getAddress, getBytes, getCreate2Address, keccak256 } from 'ethers';
import { checkV1Expiry } from './v1-expiry.mjs';
import { snapshot, portfolioRpc } from './v1-rpc.mjs';

const abi = AbiCoder.defaultAbiCoder();
const iface = new Interface([
  'function balances() view returns(uint64 coreBlock,bool ownerActive,bool walletActive,uint64 perpsE6,uint64 spotE6)',
  'function nextId() view returns(uint64)',
  'function pending() view returns(uint64 id,uint64 coreBlock,uint64 amountE6,bool fromSpot)',
  'function feeLimitE6(address) view returns(uint256)',
  'function latestStrategy(address) view returns(bytes32)',
  'function registrationBlock(bytes32) view returns(uint64)',
  'function allowedTrigger(bytes32) view returns(address)',
  'function setTrigger(bytes32,address)',
  'function withdrawUSDC(bool,uint64,uint64)', 'function acknowledgeWithdrawal(uint64)',
  'function sequence() view returns(address)', 'function boundary() view returns(address)',
  'function created(address) view returns(uint256)', 'function reserved(address) view returns(bytes32)',
  'function owner() view returns(address)', 'function factory() view returns(address)',
  'function openedIntent() view returns(bytes32)', 'function closeCount() view returns(uint64)',
  'function orderWallet(bytes32) view returns(address)',
  'function receipts(bytes32) view returns(bytes32,uint64,uint64,uint64,uint64,uint64,uint8,bool)',
  'function progress(bytes32) view returns(uint8 state,uint8 stage,uint8 action,uint64 sequence,uint64 lastFill,address owner,address source,uint64 expiry)',
  'function pending(bytes32) view returns(bytes32)', 'function stopAfterPending(bytes32) view returns(bool)',
  'function exitRevision() view returns(uint64)',
  'function exitOrder() view returns(uint64 takeProfit,uint64 stopLoss,uint64 stopLimit,uint64 expiry,address trigger)',
  'function cancel(bytes32)', 'function expire(bytes32)', 'function cancelRemaining(bytes32,bytes32)',
  'function reconcile(bytes32)', 'function releaseClosed(bytes32)',
  'function closeLong(uint64,uint64,uint64,uint64)', 'function isLong() view returns(bool)',
  'function closeShort(uint64,uint64,uint64,uint64)', 'function closeWithExit(uint64,uint64,uint64,uint64,uint64)',
  'function setExit(uint64,uint64,uint64,uint64,address,uint64)',
  'function cancelExit(uint64)', 'function executeExit(uint64)',
]);

function requireMatch(value) {
  if (!value) throw Error('Check contract version, issuing wallet and order status.');
}
function matches(code, spec) {
  const bytes = getBytes(code);
  for (const [offset, size] of spec.ranges) bytes.fill(0, offset, offset + size);
  return keccak256(bytes) === spec.hash;
}

// No event index or server. Only inspect the selected page of CREATE2 children.
export async function positions({ releases, factory, owner, offset = 0, limit = 3, index }) {
  owner = getAddress(owner);
  factory = getAddress(factory);
  requireMatch(owner !== ZeroAddress && Number.isSafeInteger(offset) && offset >= 0 &&
    Number.isSafeInteger(limit) && limit > 0 && limit <= 5);
  const head = await snapshot(owner,{rpc:portfolioRpc()});
  const read = (to, method, ...args) => head.read(to, iface, method, args);
  const first = async (...args) => (await read(...args))[0];
  const code = await head.code(factory);
  // Percentage and directional engines deploy the same factory. Verify both ends.
  const candidates = Object.keys(releases).filter(key => matches(code, releases[key].factory));
  requireMatch(candidates.length);
  const [engine, total] = await Promise.all([first(factory,'sequence'), first(factory,'created',owner)]);
  const engineCode = await head.code(engine);
  const version = candidates.find(key => matches(engineCode, releases[key].engine));
  requireMatch(version && total <= BigInt(Number.MAX_SAFE_INTEGER));
  const spec = releases[version], directional = version === 'perp';
  const indexed = ['beforeCap','beforeSides','exits','perp'].includes(version);
  const exits = indexed || version === 'beforeIndex';
  const [boundary, id] = await Promise.all([first(engine,'boundary'), first(engine,'reserved',owner)]);
  requireMatch(boundary === factory);
  const count = Number(total);
  if (index !== undefined) {
    requireMatch(Number.isSafeInteger(index) && index > 0 && index <= count);
    offset = count-index;
    limit = 1;
  }
  const initHash = keccak256(concat([spec.creation, abi.encode(['address'], [owner])]));
  const strategies = new Map();
  function strategy(key) {
    if (key === ZeroHash) return null;
    if (!strategies.has(key)) strategies.set(key, (async () => {
      const p = await read(engine,'progress',key);
      requireMatch(p.owner === owner && p.source === owner && p.state > 0n);
      const [pending,trigger,registered] = await Promise.all([
        p.state === 2n ? first(engine,'pending(bytes32)',key) : ZeroHash,
        first(engine,'allowedTrigger',key), indexed ? first(engine,'registrationBlock',key) : 0n,
      ]);
      let canStop = false, stopping = false;
      if (exits && p.state === 2n && key === id) {
        stopping = await first(engine,'stopAfterPending',key);
        if (!stopping) {
          try {
            canStop = await head.call({from:owner,to:engine,data:iface.encodeFunctionData('cancelRemaining',[key,pending])}) === '0x';
          } catch { /* Last action or no reliable simulation. */ }
        }
      }
      return { id:key, trigger, registered:Number(registered), editable:!directional && version!=='initial' && p.state===1n && !p.lastFill && Number(p.expiry)>head.time, state:Number(p.state), stage:Number(p.stage), action:Number(p.action),
        expiry:Number(p.expiry), pending, canStop, stopping };
    })());
    return strategies.get(key);
  }
  async function wallet(index) {
    const salt = keccak256(abi.encode(['uint256','address','uint256'], [networkId,owner,index]));
    const address = getCreate2Address(factory,salt,initHash);
    requireMatch(matches(await head.code(address),spec.wallet));
    const [user,parent,intent,reserved,closeCount,revision,order,raw,balances,withdrawal,nextId,feeLimit] = await Promise.all([
      first(address,'owner'), first(address,'factory'), first(address,'openedIntent'), first(engine,'reserved',address),
      first(address,'closeCount'), exits ? first(address,'exitRevision') : 0n, exits ? read(address,'exitOrder') : null,
      head.call({from:owner,to:'0x0000000000000000000000000000000000000800',
        data:abi.encode(['address','uint16'],[address,perpIndex])}),
      read(address,'balances'), read(address,'pending()'), first(address,'nextId'), first(factory,'feeLimitE6',address),
    ]);
    requireMatch(user === owner && parent === factory && raw.length === 322);
    const [lots,entry,,leverage,isolated] = abi.decode(['int64','uint64','int64','uint32','bool'],raw);
    const short = lots < 0n ? -lots * 1000000n : 0n;
    const long = directional && lots > 0n ? lots * 1000000n : 0n;
    if (directional && lots !== 0n)
      requireMatch(intent !== ZeroHash && await first(address,'isLong') === (lots > 0n));
    let key = reserved;
    if (intent !== ZeroHash) {
      const [bound, original] = await Promise.all([first(factory,'orderWallet',intent),first(engine,'receipts',intent)]);
      requireMatch(bound === address && original !== ZeroHash && (reserved === ZeroHash || original === reserved));
      key = original;
    } else if (indexed && key===ZeroHash) key = await first(engine,'latestStrategy',address);
    const exit = order?.expiry ? { takeProfit:order.takeProfit,stopLoss:order.stopLoss,stopLimit:order.stopLimit,
      expiry:Number(order.expiry),trigger:order.trigger } : null;
    return {index,address,intent,closeCount,short,long,isolated,lots,leverage,feeLimit,
      balances:balances.toObject(),withdrawal:withdrawal.id ? withdrawal.toObject() : null,nextId,
      entryPrice:(long || short) ? entry*10000000000n/(long || short) : 0n,
      revision,exit,strategy:await strategy(key)};
  }
  const [active,wallets] = await Promise.all([strategy(id),
    Promise.all(Array.from({length:Math.min(limit,count-offset)},(_,i)=>wallet(count-offset-i)))]);
  const market = wallets.some(w=>w.short || w.long) ? await readMarket(head).catch(()=>null) : null;
  head.checkFresh();
  return { directional,market,owner,engine,factory,exits,count,offset,block:head.block,time:head.time,active,wallets };
}

async function readMarket(head) {
  const data = abi.encode(['uint32'],[perpIndex]);
  const read = endpoint => head.call({to:'0x0000000000000000000000000000000000000'+endpoint,data});
  const [markData,bookData] = await Promise.all([read('806'),read('80e')]);
  const [mark] = abi.decode(['uint64'],markData);
  const [bid,ask] = abi.decode(['uint64','uint64'],bookData);
  requireMatch(mark>0n && ask>bid && bid>0n);
  return {mark:mark*10000n,bid:bid*10000n,ask:ask*10000n};
}

// Re-read the exact child before signing. Never resolve a stale page index to a different wallet.
export async function preparePosition(input, action) {
  const page = await positions(input);
  const {owner,engine,active,time} = page;
  const w = page.wallets.find(item=>item.address === action.wallet);
  let to, args, method = action.method;
  if (['cancel','expire','cancelRemaining','reconcile','releaseClosed'].includes(method)) {
    requireMatch(active && active.id === action.id && active.pending === action.pending);
    to = engine;
    args = method === 'cancelRemaining' ? [active.id,active.pending] :
      [method === 'reconcile' ? active.pending : active.id];
  } else {
    requireMatch(w && w.revision === action.revision && w.closeCount === action.closeCount);
    to = w.address;
    if (method === 'withdrawUSDC') {
      const b = w.balances;
      requireMatch(!w.withdrawal && w.nextId===action.nextId && b.ownerActive && b.walletActive &&
        w.short===action.short && (!page.directional || w.long===action.long) && (w.strategy?.id ?? ZeroHash)===action.strategyId &&
        (w.strategy?.state ?? 0)===action.strategyState && typeof action.fromSpot==='boolean' &&
        action.amount>0n && action.amount<=((1n<<64n)-1n)/100n &&
        action.amount<=(action.fromSpot ? b.spotE6 : b.perpsE6));
      args = [action.fromSpot,action.amount,w.nextId];
    } else if (method === 'acknowledgeWithdrawal') {
      const request = w.withdrawal;
      requireMatch(request && request.id===action.requestId && request.amountE6===action.amount &&
        request.fromSpot===action.fromSpot && request.coreBlock<w.balances.coreBlock &&
        ['confirmed','failed'].includes(action.outcome));
      args = [request.id];
    } else if (method === 'setTrigger') {
      requireMatch(active && w.strategy?.id===active.id && active.id===action.id &&
        active.trigger===action.previous && active.trigger!==action.trigger && active.pending===action.pending);
      to = engine;
      args = [active.id,action.trigger];
    } else if (method === 'closeShort' || method === 'closeLong') {
      const size = method === 'closeLong' ? w.long : w.short;
      requireMatch(action.size > 0n && action.size <= size && action.size % 1000000n === 0n &&
        action.deadline > time && action.deadline <= time + 300);
      args = [action.size,action.limit,w.closeCount,action.deadline];
      if (w.exit) { method = 'closeWithExit'; args.push(w.revision); }
    } else if (page.exits && method === 'setExit') {
      checkV1Expiry(action.expiry,time);
      args = [action.tp,action.sl,action.cap,action.expiry,action.trigger,w.revision];
    } else if (page.exits && w.exit && ['executeExit','cancelExit'].includes(method)) {
      args = [w.revision];
    } else throw Error('Unsupported request.');
  }
  const from = method === 'executeExit' && action.caller ? getAddress(action.caller) : owner;
  requireMatch(from !== ZeroAddress);
  const tx = {from,to,data:iface.encodeFunctionData(method,args)};
  const head = await snapshot(from);
  requireMatch(await head.call(tx) === '0x');
  head.checkFresh();
  return {...tx,chainId:chainHex,value:'0x0'};
}
