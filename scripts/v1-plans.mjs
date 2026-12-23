// Shared by the offline CLI and the browser testnet client. No wallet or filesystem access.
import { TypedDataEncoder, ZeroAddress, getAddress } from 'ethers';
import { config } from '../lib/config.mjs';
import { orderCap, shape } from '../lib/blocks.mjs';
import { hyperEvmPolicy, types as hedgeTypes, perpTypes } from '../lib/policy.mjs';
import { checkV1Expiry } from './v1-expiry.mjs';
import { asSpotPlan } from './v1-spot.mjs';
import { asPairPlan } from './v1-spot-pair.mjs';

const testnet = config({ NODE_ENV: 'test', EAVE_NETWORK: 'testnet' });
export const notice = 'HyperEVM testnet HYPE only. Maximum 30 days. V1 support may end with Kinetiq managed signing. Cancellation and expiry do not return funds automatically. Withdraw USDC manually with the creating wallet before support ends. Better execution prices may exceed the notional cap. Partial and unfilled orders do not settle automatically and may lock reserves and strategies.';
export function address(value) {
  const a = getAddress(value);
  if (a === ZeroAddress) throw Error('Zero address prohibited.');
  return a;
}

export function hedgePlan(input, now = Math.floor(Date.now()/1000)) {
  return preparePlan(input, now, false);
}

export function pairPlan(input, now) {
  return asPairPlan(input, now, spotPlan);
}

export function spotPlan(input, now) {
  return asSpotPlan(input, now, perpPlan);
}

export function perpPlan(input, now = Math.floor(Date.now()/1000)) {
  return directionalPlan(input,now,testnet);
}

// The deployment record determines the domain. Never use a network, engine
// or token address chosen by a policy file as the source of authority.
export function candidatePlan(input,deployment,kind,now=Math.floor(Date.now()/1000)) {
  if(!['hedge','perp'].includes(kind) || ![998,999].includes(deployment.chainId)) throw Error('Unknown release');
  const engine=address(deployment[kind].engine);
  if(input.engine && address(input.engine)!==engine) throw Error('Wrong engine');
  const network=config({EAVE_NETWORK:deployment.chainId===999?'mainnet':'testnet'});
  const payload={...input,engine};
  const result=kind==='perp'?directionalPlan(payload,now,network):preparePlan(payload,now,false,network);
  result.notice='HYPE IOC. Sales may execute above the admission cap. Manual withdrawal. Incomplete receipts may require all fee recipients and the owner.';
  return result;
}

function directionalPlan(input,now,network) {
  // Fixed-size perp inputs deliberately have no ratio, maxSize or sell-only floor.
  const blocks = input.plan.blocks.map(b => {
    if (b.kind !== 'then') return b;
    const keys = ['size', 'limitPrice', 'maxUsd', 'slippage'];
    if (!shape(b.limits, keys) && !shape(b.limits, [...keys,'budgetUsd']))
      throw Error('Specify size, limitPrice, maxUsd and slippage.');
    const {size,limitPrice,...limits} = b.limits;
    return {...b,limits:{...limits,maxSize:size,floor:limitPrice}};
  });
  return preparePlan({...input, plan:{...input.plan,blocks}}, now, true,network);
}

function preparePlan({ plan, engine, owner, hedges, initialTrigger, at, nonce }, now, directional,network=testnet) {
  const types = directional ? perpTypes : hedgeTypes;
  if (!Number.isSafeInteger(at) || at <= 0 || at > now || typeof nonce !== 'string' || !/^[0-9]{1,78}$/.test(nonce))
    throw Error('Set at in seconds and nonce to an unused integer string.');
  const user = address(owner);
  const message = hyperEvmPolicy(plan, network, {
    owner: user, source: user, hedges: hedges.map(address), initialTrigger, now: at, nonce: BigInt(nonce),
  }, directional);
  if (message.expiry <= now) throw Error('Strategy expired.');
  checkV1Expiry(message.expiry,now);
  const limits = message.stages.flatMap(stage => stage.actions).map(a => {
    if (a.asset !== 2 || a.maxUsd > 1_000n * 100_000_000n) throw Error('THEN supports HYPE up to 1,000 USD.');
    const cap = orderCap(a.maxUsd, a.budgetUsd, a.leverage);
    // USD E8 to token E6. Round each share down exactly as in TriggerRoyalties.
    return { hedge: a.hedge, feeLimitE6: cap * 350n / 100_000_000n + cap * 150n / 100_000_000n };
  });
  const domain = { name: 'Eave Sequence', version: '3', chainId: network.chainId, verifyingContract: address(engine) };
  return { notice, broadcast: false, limits, totalFeeLimitE6: limits.reduce((n, a) => n + a.feeLimitE6, 0n),
    id: TypedDataEncoder.hash(domain, types, message), domain, types, primaryType: 'Strategy', message };
}
