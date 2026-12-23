// A single real wallet and two unique reservation keys for the v3 provider ABI.
import { AbiCoder, TypedDataEncoder, getAddress, keccak256, parseUnits, formatUnits } from 'ethers';
import { shape } from '../lib/blocks.mjs';
import { spotTypes, spotWire } from './v1-spot.mjs';

export const pairNotice = 'Chain 998 only. Fund only the pair wallet. The exit key is never a deposit address. A provider may settle matching Core balances. An owner confirmation may still be needed for other fee tiers or improved sell prices. The sell uses credited HYPE rounded down to lots. The gain threshold is gross of fees. Partial fills can lock the strategy and reserve. Withdraw manually before V1 ends.';

export const pairTypes = {
  ...spotTypes,
  Action:spotTypes.Action.map(field => ({ ...field, name:({
    limitPrice:'buyLimitE8OrGainBps', hedge:'reservationKey',
  })[field.name] ?? field.name })),
};

export function exitKey(wallet) {
  const hash = keccak256(AbiCoder.defaultAbiCoder().encode(['string','address'],['Eave spot exit',wallet]));
  return getAddress('0x'+hash.slice(-40));
}

export function pairWire(message) {
  return spotWire({...message, stages:message.stages.map(stage => ({
    ...stage, actions:stage.actions.map(({reservationKey,buyLimitE8OrGainBps,...rest}) => ({
      ...rest, hedge:reservationKey, limitPrice:buyLimitE8OrGainBps,
    })),
  }))});
}

export function asPairPlan(input, now, prepareSpot) {
  const wallet = getAddress(input.wallet);
  const blocks = input.plan.blocks.slice();
  const [buy, gain, sell] = blocks.slice(-3);
  if ('hedges' in input || blocks.length < 4 || blocks.slice(0,-3).some(b=>b.kind==='then') ||
      buy.kind !== 'then' || buy.side !== 'buy' ||
      !shape(gain,['kind','asset','field','op','value']) || gain.kind !== 'if' ||
      gain.asset !== 'HYPE' || gain.field !== 'gainPct' || gain.op !== 'ge' ||
      typeof gain.value !== 'string' || !/^\d{1,3}(\.\d{1,2})?$/.test(gain.value) ||
      !shape(sell,['kind','asset','side','limits']) || sell.kind !== 'then' ||
      sell.side !== 'sell' || sell.asset !== 'HYPE' || !shape(sell.limits,['maxUsd']))
    throw Error('Expected one wallet, entry conditions, HYPE buy, IF gainPct >= percent, HYPE sell with maxUsd.');
  const bps = parseUnits(gain.value,2);
  if (bps < 1n || bps > 10000n) throw Error('Gain must be between 0.01% and 100%.');

  // The v3 IF watches for a nonzero bid. The signed exit action enforces the
  // dynamic threshold in the wallet. No user-supplied fixed exit price or size.
  blocks.splice(-2,2,{...gain,field:'bid',value:'0.00000001'},{
    ...sell,limits:{...sell.limits,size:buy.limits.size,limitPrice:formatUnits(bps,8),slippage:'0'},
  });
  const plan = prepareSpot({...input,hedges:[wallet,exitKey(wallet)],plan:{...input.plan,blocks}},now);
  const message = {...plan.message, stages:plan.message.stages.map(stage => ({
    ...stage,actions:stage.actions.map(({hedge,limitPrice,...rest}) => ({
      ...rest,reservationKey:hedge,buyLimitE8OrGainBps:limitPrice,
    })),
  }))};
  const limits = plan.limits.map(({feeLimitE6},i) => ({wallet,side:i?'sell':'buy',feeLimitE6}));
  const walletFeeLimitE6 = limits.reduce((max,l)=>l.feeLimitE6>max?l.feeLimitE6:max,0n);
  return {...plan,limits,wallet,walletFeeLimitE6,gainBps:bps,notice:pairNotice,
    message,types:pairTypes,id:TypedDataEncoder.hash(plan.domain,pairTypes,message)};
}
