import {
  getBytes,
  hexlify,
  zeroPadValue,
  sha256,
  AbiCoder,
  Interface,
  TypedDataEncoder,
  getAddress,
  getCreate2Address,
  keccak256,
  concat,
  ZeroAddress,
} from 'ethers';

export const actionType =
  'tuple(uint8 side,uint64 limit,uint64 budget,uint64 size,uint64 maxUsd,uint8 leverage,uint8 ratio,uint16 slippageBps,bool gtc,uint64 cancelBid,bool cancelAbove,uint16 gainBps)';
export const predicateType = 'tuple(uint8 join,uint8 asset,uint8 field,bool above,int64 value)';
export const planType =
  'tuple(uint64 expiry,address trigger,tuple(' +
  predicateType +
  '[] conditions,' +
  actionType +
  '[] actions)[] stages)';
export const factoryABI = new Interface([
  'function count(address) view returns (uint256)',
  'function strategies(address,uint256) view returns (address)',
  'function ownerOf(address) view returns (address)',
  'function predict(address,uint256) view returns(address)',
  'function create(uint256,' + planType + ',bytes,bool) returns(address)',
  ...['implementation', 'reader', 'spot', 'margin', 'treasury'].map(
    (k) => 'function ' + k + '() view returns (address)',
  ),
  'event StrategyCreated(address indexed owner,address indexed strategy,bytes32 indexed id,uint256 index)',
  'event StrategyChanged(address indexed strategy,bytes32 indexed id,uint8 state,uint8 stage,uint8 action,address trigger)',
]);
export const strategyABI = new Interface([
  'function plan() view returns (' + planType + ')',
  'function update(bytes32,' + planType + ',bytes)',
  'function execute(bytes32)',
  'function reconcile(bytes32) returns(uint8)',
  'function cancel(bytes32)',
  'function setTrigger(bytes32,address)',
  'function provision(uint8)',
  'function expire()',
  'function releaseHedge()',
  'function wallet(uint8) view returns (address)',
  'function key(uint8) view returns(bytes32)',
  ...['owner', 'trigger', 'registry'].map((k) => 'function ' + k + '() view returns(address)'),
  ...['status', 'stage', 'action', 'length', 'provisioned', 'cursor'].map(
    (k) => 'function ' + k + '() view returns(uint8)',
  ),
  ...['nextIntent', 'pending', 'id'].map((k) => 'function ' + k + '() view returns(bytes32)'),
  'function revision() view returns(uint256)',
  'function stopAfterPending() view returns(bool)',
]);
const coder = AbiCoder.defaultAbiCoder();
export const side = { spotBuy: 0, spotSell: 1, long: 2, short: 3, hedge: 4 };
export function action(kind, values) {
  if (!Object.hasOwn(side, kind)) throw Error('Unknown THEN');
  const defaults = {
    limit: 0,
    budget: 0,
    size: 0,
    maxUsd: 0,
    leverage: 0,
    ratio: 0,
    slippageBps: 0,
    gtc: false,
    cancelBid: 0,
    cancelAbove: false,
    gainBps: 0,
  };
  for (const key of Object.keys(values))
    if (!Object.hasOwn(defaults, key)) throw Error('Unknown action field ' + key);
  return { ...defaults, ...values, side: side[kind] };
}
export function strategyAddress(factory, implementation, user, index) {
  const salt = keccak256(coder.encode(['address', 'uint256'], [user, index]));
  const init = concat([
    '0x3d602d80600a3d3981f3',
    '0x363d3d373d3d3d363d73',
    implementation,
    '0x5af43d82803e903d91602b57fd5bf3',
  ]);
  return getCreate2Address(factory, salt, keccak256(init));
}
export function approval(chainId, factory, user, strategy, revision, plan) {
  if (![998,999].includes(chainId) || getAddress(user) === ZeroAddress) throw Error('Invalid domain');
  const domain = { name: 'Eave Unified', version: '1', chainId, verifyingContract: getAddress(factory) };
  const types = {
    Strategy: [
      { name: 'owner', type: 'address' },
      { name: 'strategy', type: 'address' },
      { name: 'revision', type: 'uint256' },
      { name: 'planHash', type: 'bytes32' },
    ],
  };
  const message = {
    owner: getAddress(user),
    strategy: getAddress(strategy),
    revision,
    planHash: keccak256(coder.encode([planType], [plan])),
  };
  return { domain, types, message, id: TypedDataEncoder.hash(domain, types, message) };
}

// EIP-1193 adapter, read-only. Pin the factory AND the contracts it references
// before showing deposit addresses or asking the user for a signature.
export async function inspectDeployment(provider, factory, pins, chainId = 998) {
  const rpc = (method, params = []) => provider.request({ method, params });
  const check = (ok) => {
    if (!ok) throw Error('Unified deployment mismatch');
  };
  const main = chainId === 999;
  const expected = main ? '0x3e7' : '0x3e6';
  check(main || chainId === 998);
  if (main) check(pins.mainnet?.chainId === 999 && getAddress(pins.mainnet.factory) === getAddress(factory));
  check((await rpc('eth_chainId')) === expected);
  const tag = await rpc('eth_blockNumber');
  const block = () => rpc('eth_getBlockByNumber', [tag, false]);
  const header = await block();
  check(/^0x[0-9a-f]{64}$/i.test(header.hash) && header.number === tag);
  const call = async (to, data) => rpc('eth_call', [{ to, data }, tag]);
  const addr = async (to, data) => {
    const value = await call(to, data);
    check(/^0x0{24}[a-f0-9]{40}$/i.test(value));
    const result = getAddress('0x' + value.slice(26));
    check(result !== ZeroAddress);
    return result;
  };
  async function verify(to, pin, controller) {
    const bytes = getBytes(await rpc('eth_getCode', [to, tag]));
    if (main) check(sha256(bytes) === pins.mainnet.runtime[to.toLowerCase()]);
    for (const [offset, size] of pin.ranges) {
      check(size === 32 && offset + size <= bytes.length);
      if (controller)
        check(hexlify(bytes.slice(offset, offset + size)) === zeroPadValue(controller, 32).toLowerCase());
      bytes.fill(0, offset, offset + size);
    }
    check(sha256(bytes) === '0x' + pin.sha256);
  }
  const root = getAddress(factory);
  const F = pins.EavefiStrategyFactory,
    S = pins.UnifiedSpot,
    M = pins.UnifiedMargin;
  await verify(root, F);
  if (main) {
    const start = pins.mainnet.fromBlock;
    check(Number.isSafeInteger(start) && start > 0 && BigInt(start) <= BigInt(tag));
    check((await call(root,F.deploymentBlock)) === '0x'+start.toString(16).padStart(64,'0'));
  }
  const [impl, spot, margin, reader] = await Promise.all(
    [F.implementation, F.spot, F.margin, F.reader].map((selector) => addr(root, selector)),
  );
  await Promise.all([
    verify(impl, pins.EavefiStrategy),
    verify(spot, S),
    verify(margin, M),
    verify(reader, pins.reader),
  ]);
  const market = await addr(spot, S.market);
  await verify(market, pins.EavefiSpotMarket, spot);
  for (const [target, selector] of [
    [impl, pins.EavefiStrategy.registry],
    [spot, S.registry],
    [margin, M.registry],
    [margin, M.feePayer],
    [market, pins.EavefiSpotMarket.owner],
  ])
    check((await addr(target, selector)) === root);
  const token = main ? '0xb88339cb7199b77e23db6e890353e22632ba630f' : '0x2b3370ee501b4a559b57d449569354196457d8ab';
  check((await addr(margin, M.feeToken)).toLowerCase() === token);
  check(header.hash === (await block()).hash && (await rpc('eth_chainId')) === expected);
  return { root, impl, spot, margin, market, reader, tag };
}

export const spotABI = new Interface([
  'function orders(bytes32) view returns(address,address,uint8,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint128,bool,bool)',
  'function stop(bytes32)',
  'function cancelOrder(bytes32,bool)',
  'function available(bytes32,uint64) view returns(uint64)',
  'function withdrawalId(bytes32,uint64) view returns(uint64)',
  'function pending(bytes32,uint64) view returns(uint64,uint64,uint64,uint8,bool)',
  'function withdraw(bytes32,uint64,uint64)',
  'function acknowledge(bytes32,uint64,uint64)',
]);
export const walletABI = new Interface([
  'function balances() view returns(uint64,bool,bool,uint64,uint64)',
  'function pending() view returns(uint64,uint64,uint64,bool)',
  'function nextId() view returns(uint64)',
  'function withdrawUSDC(bool,uint64,uint64)',
  'function acknowledgeWithdrawal(uint64)',
  'function closeCount() view returns(uint64)',
  'function closeShort(uint64,uint64,uint64,uint64)',
  'function closeLong(uint64,uint64,uint64,uint64)',
]);
