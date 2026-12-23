// Explicit spot authorization. Use the same validated fixed-size inputs and wire layout as V1.
import { Interface, TypedDataEncoder, parseUnits } from 'ethers';
import { perpTypes, perpWire } from '../lib/policy.mjs';

export const spotNotice = 'Testnet HYPE/USDC spot only. Maximum 30 days. Each THEN needs a separate funded spot wallet. Confirm the full fill before withdrawing. Partial or unverified fills can lock the strategy and fee reservation. Withdraw both tokens manually before V1 support ends.';

export const spotTypes = {
  ...perpTypes,
  Action: perpTypes.Action.map(field => field.name === 'isBuy' ? { ...field, name: 'buySpot' } : field),
};

function mapActions(message, transform) {
  return { ...message, stages: message.stages.map(stage => ({
    ...stage, actions: stage.actions.map(transform),
  })) };
}

export function spotWire(message) {
  return perpWire(mapActions(message, ({ buySpot, ...rest }) => ({ ...rest, isBuy: buySpot })));
}

export function asSpotPlan(input, now, prepareFixedSize) {
  const blocks = input.plan.blocks.map(block => {
    if (block.kind !== 'then') return block;
    if (block.asset !== 'HYPE' || !['buy', 'sell'].includes(block.side) ||
        ('leverage' in block && block.leverage !== 1) || !block.limits || 'budgetUsd' in block.limits)
      throw Error('Spot requires HYPE buy or sell without leverage or a margin budget.');
    return { ...block, side: block.side === 'buy' ? 'long' : 'short' };
  });
  const plan = prepareFixedSize({ ...input, plan: { ...input.plan, blocks } }, now);
  const message = mapActions(plan.message, ({ isBuy, ...rest }) => ({ ...rest, buySpot: isBuy }));
  return { ...plan, message, types: spotTypes, notice: spotNotice,
    id: TypedDataEncoder.hash(plan.domain, spotTypes, message) };
}

const management = new Interface([
  'function confirmFill(bytes32 intent,uint64 size,uint64 usd)',
  'function withdrawSpot(uint64 token,uint64 amountE8,uint64 expectedId)',
  'function acknowledgeWithdrawal(uint64 id)',
]);

function units(value) {
  if (typeof value !== 'string' || !/^\d{1,12}(\.\d{1,8})?$/.test(value) || parseUnits(value,8) === 0n)
    throw Error('Provide a positive decimal with up to eight places.');
  return parseUnits(value,8);
}

// Offline only. The wallet owner must check the file against HyperCore before signing.
// Allocate no credit for unmatched client IDs, duplicate trades or partial fills.
export function spotConfirmation(intent, side, size, fills) {
  if (!['buy','sell'].includes(side) || !Array.isArray(fills)) throw Error('Invalid spot fill inputs.');
  const expected = units(size);
  const cloid = '0x' + intent.slice(-32);
  const seen = new Set();
  let actual = 0n, usd = 0n;
  for (const f of fills) {
    if (f.cloid !== cloid) continue;
    if (f.coin !== '@1035' || f.side !== (side === 'buy' ? 'B' : 'A') ||
        !Number.isSafeInteger(f.tid) || seen.has(f.tid)) throw Error('Invalid or duplicate HYPE/USDC fill.');
    seen.add(f.tid);
    const quantity = units(f.sz);
    const value = quantity * units(f.px);
    if (quantity % 1_000_000n !== 0n || value % 100_000_000n !== 0n) throw Error('Invalid spot precision.');
    actual += quantity;
    usd += value / 100_000_000n;
  }
  if (actual !== expected) throw Error('Full spot fill required.');
  return { side, sizeE8:actual, grossUsdE8:usd, trades:[...seen],
    data:management.encodeFunctionData('confirmFill',[intent,actual,usd]) };
}

export function spotReturn(token, amount, id) {
  if (!/^[1-9]\d{0,19}$/.test(id)) throw Error('Invalid withdrawal ID.');
  if (token === undefined) return management.encodeFunctionData('acknowledgeWithdrawal',[id]);
  if (!['HYPE','USDC'].includes(token)) throw Error('Withdraw HYPE or USDC only.');
  return management.encodeFunctionData('withdrawSpot',[token === 'HYPE' ? 1105 : 0,units(amount),id]);
}
