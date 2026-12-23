// The strategy file, browser, monitor and EVM codec share this grammar and order.
import { fixed, display, unit } from './decimal.mjs';
export const assets = Object.freeze(['BTC', 'ETH', 'HYPE', 'SOL']);
export const precision = Object.assign(Object.create(null),{ BTC: 5, ETH: 4, HYPE: 2, SOL: 2 });
export function isMarketName(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(name) &&
    !Object.hasOwn(Object.prototype, name);
}
export function registerMarket(name, digits, { skipUnsupportedName = false } = {}) {
  if (!Number.isInteger(digits) || digits < 0 || digits > 6 ||
      (assets.includes(name) && precision[name] !== digits)) throw Error('Invalid HyperCore precision');
  if (typeof name !== 'string' || !name) throw Error('Invalid HyperCore symbol');
  if (!isMarketName(name)) {
    if (skipUnsupportedName) return false;
    throw Error('Invalid HyperCore symbol');
  }
  precision[name] = digits;
  return true;
}
// Market metadata takes precedence over the native defaults used by a fixed catalog.
export const maxLeverageValue = 255; // uint8 in Action and the HyperCore metadata
const nativeLeverage = Object.freeze({ BTC: 40, ETH: 25, HYPE: 10 });
export function leverageLimit(asset, config = {}) {
  const limit = config.maxLeverage?.[asset];
  if (Number.isInteger(limit) && limit >= 1 && limit <= maxLeverageValue) return limit;
  if (asset === 'SOL') return config.network === 'mainnet' ? 20 : 10;
  return Object.hasOwn(nativeLeverage, asset) ? nativeLeverage[asset] : 1;
}
// Both the compact HTTP feed and the full catalog consume HyperCore market metadata.
export function marketLeverage(asset, network, limit) {
  if (limit == null) return leverageLimit(asset, { network });
  return Number.isInteger(limit) && limit >= 1 && limit <= maxLeverageValue ? limit : 1;
}
// The index is part of the signed policy. Append new fields without renumbering.
export const fields = Object.freeze(['mark', 'bid', 'funding', 'spread']);
export function marketValue(market, field) {
  if (field !== 'spread') return market?.[field] ?? null;
  try {
    const bid = fixed(market.bid), ask = fixed(market.ask);
    if (bid <= 0n || ask <= bid) return null;
    const sum = bid + ask;
    // Round up in E8 percentage points. A <= comparison then agrees exactly
    // with the contract's cross product, even a fraction above the limit.
    return display(((ask - bid) * 200n * unit + sum - 1n) / sum);
  } catch {
    return null;
  }
}
// Only v1 files use relative durations. New plans carry an absolute Unix timestamp.
const legacyDurations = [3600, 21600, 86400, 259200, 604800];
export const maxConditions = 12,
  maxActions = 8;
const minimumNotional = 10n * unit;
export const lot = (asset) => 10n ** BigInt(8 - precision[asset]);
export const emptyPlan = (network) => ({
  version: 2, network, expiry: Math.ceil(Date.now() / 60_000) * 60 + 86_400, blocks: [],
});

// History and unfinished drafts stay readable after expiry. Check freshness at use time.
export function validPlanShape(plan, { draft = false } = {}) {
  if (!Array.isArray(plan?.blocks)) return false;
  if (plan.version === 1)
    return shape(plan, ['version', 'network', 'duration', 'blocks']) && legacyDurations.includes(plan.duration);
  return plan.version === 2 && shape(plan, ['version', 'network', 'expiry', 'blocks']) &&
    ((draft && plan.expiry === null) || (Number.isSafeInteger(plan.expiry) && plan.expiry > 0 &&
      Number.isFinite(new Date(plan.expiry * 1000).getTime())));
}

export function expiryAt(plan, now) {
  requireValid(validPlanShape(plan) && Number.isSafeInteger(now), 'Check the strategy format and expiry.');
  const expiry = plan.version === 1 ? now + plan.duration : plan.expiry;
  requireValid(expiry > now, 'Choose a future expiry.');
  return expiry;
}
export function newBlock(kind) {
  requireValid(['if', 'and', 'then'].includes(kind), 'Only IF, AND and THEN blocks are supported.');
  return kind === 'then'
    ? { kind, asset: '', ratio: 0, leverage: 1, limits: null }
    : { kind, asset: '', field: 'mark', op: 'le', value: '' };
}
export function requireValid(condition, message) {
  if (!condition) throw Error(message);
}
export function shape(value, keys) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}
function decimal(v, signed = false, places = 8) {
  requireValid(typeof v === 'string' && (signed || !v.startsWith('-')), 'Check the number.');
  return fixed(v, places);
}
export function threshold(block) {
  const funding = block.field === 'funding';
  const x = decimal(block.value, funding);
  if (block.field === 'spread') {
    requireValid(block.kind === 'and' && block.op === 'le',
      'Bid-ask spread requires an AND block with a ≤ comparison.');
    requireValid(x > 0n && x <= 200n * unit, 'Spread must exceed 0% and be at most 200%.');
    return x;
  }
  requireValid(
    funding ? x >= -100n * unit && x <= 100n * unit : x > 0n && x <= 100000000n * unit,
    funding ? 'Funding must be between -100% and 100%.' : 'Price must be positive and at most USD 100 million.',
  );
  return x;
}
export function limitsFor(b) {
  const l = b.limits;
  const keys = ['maxSize', 'maxUsd', 'floor', 'slippage'];
  requireValid(shape(l, keys) || shape(l, [...keys, 'budgetUsd']), 'Enter all order limits.');
  const maxSize = decimal(l.maxSize),
    maxUsd = decimal(l.maxUsd),
    floor = decimal(l.floor),
    bps = decimal(l.slippage, false, 2);
  requireValid(
    maxSize > 0n && maxSize % lot(b.asset) === 0n,
    `Enter the maximum quantity in multiples of ${display(lot(b.asset))} ${b.asset}.`,
  );
  requireValid(
    maxUsd > 0n && floor > 0n && bps <= 100n,
    'Enter a positive maximum and floor price with 0–1% slippage.',
  );
  let budgetUsd = 0n;
  if (Object.hasOwn(l, 'budgetUsd') && l.budgetUsd !== '') {
    budgetUsd = decimal(l.budgetUsd);
    requireValid(budgetUsd > 0n, 'Enter a positive budget.');
  }
  return { maxSize, maxUsd, floor, bps, budgetUsd };
}
// Only complete stages are monitorable. The editor may temporarily have empty fields.
export function stages(plan, config, { requireLimits = false, checkOrderMinimum = false, directional = false } = {}) {
  const { network, symbols } = config;
  requireValid(
    validPlanShape(plan) &&
      plan.network === network &&
      plan.blocks.length <= maxActions + maxConditions,
    'Check the strategy version, network and expiry.',
  );
  const result = [],
    ratios = new Map();
  let actions = 0,
    conditions = 0;
  for (const [i, b] of plan.blocks.entries()) {
    const check = (v, m) => requireValid(v, `Block ${i + 1} · ${m}`);
    check(b && symbols.includes(b.asset) && Object.hasOwn(precision,b.asset), 'Select an asset.');
    const prev = result.at(-1);
    if (b.kind === 'then') {
      const keys = ['kind', 'asset', directional ? 'side' : 'ratio', 'limits'];
      check(prev && (shape(b, keys) || shape(b, [...keys, 'leverage'])), 'Add IF first.');
      const leverage = Object.hasOwn(b, 'leverage') ? b.leverage : 1;
      const maximum = leverageLimit(b.asset, config);
      check(Number.isInteger(leverage) && leverage >= 1 && leverage <= maximum,
        `Choose integer leverage from 1 to ${maximum} for ${b.asset}.`);
      check(++actions <= maxActions, `Use at most ${maxActions} THEN blocks.`);
      if (directional) {
        check(b.asset === 'HYPE' && ['long', 'short'].includes(b.side), 'Choose HYPE long or short.');
      } else {
        check([25, 50, 100].includes(b.ratio), 'Select a hedge ratio.');
        ratios.set(b.asset, (ratios.get(b.asset) ?? 0) + b.ratio);
        check(ratios.get(b.asset) <= 100, `Total hedge ratios for ${b.asset} cannot exceed 100%.`);
      }
      if (b.limits !== null || requireLimits)
        try {
          const { maxUsd, budgetUsd } = limitsFor(b);
          // Preflight new exports and signed orders. Existing v1 watches only evaluate conditions.
          if (requireLimits || checkOrderMinimum) {
            requireValid(maxUsd >= minimumNotional, 'Set the maximum order to at least 10 USD.');
            requireValid(orderCap(maxUsd, budgetUsd, leverage) >= minimumNotional,
              'Leverage and budget cannot cover the 10 USD minimum.');
          }
        } catch (e) {
          check(false, e.message);
        }
      prev.actions.push({ index: i, block: b });
    } else {
      check(
        shape(b, ['kind', 'asset', 'field', 'op', 'value']) &&
          fields.includes(b.field) &&
          ['le', 'ge'].includes(b.op),
        'Check the condition format.',
      );
      check(++conditions <= maxConditions, `Use at most ${maxConditions} conditions.`);
      if (b.kind === 'if') {
        check(!prev || prev.actions.length > 0, 'Add THEN before another IF.');
        result.push({ conditions: [], actions: [] });
      } else {
        check(b.kind !== 'or', 'OR is unsupported. Use IF and AND.');
        check(prev && b.kind === 'and', 'Check the condition order.');
        // AND after THEN keeps the same IF and rechecks all conditions on a fresh observation.
        // Copy the list so later conditions never affect an earlier action.
        if (prev.actions.length) result.push({ conditions: [...prev.conditions], actions: [] });
      }
      try {
        threshold(b);
      } catch (e) {
        check(false, e.message);
      }
      result.at(-1).conditions.push({ index: i, block: b });
    }
  }
  requireValid(result.length, 'Start with IF.');
  requireValid(result.at(-1).actions.length, 'Add THEN below the condition.');
  return result;
}
// Max initial margin plus 500 ppm on notional. Floor margin before multiplying
// to leave room for both fee floors, even at the smallest 1e-8 USD boundary.
export function orderCap(maxUsd, budgetUsd, leverage) {
  if (!budgetUsd) return maxUsd;
  const multiple = BigInt(leverage);
  const cap = budgetUsd * 1_000_000n / (1_000_000n + 500n * multiple) * multiple;
  return cap < maxUsd ? cap : maxUsd;
}
export function quote(b, market, available) {
  const { maxSize, maxUsd, floor, bps, budgetUsd } = limitsFor(b);
  const leverage = Object.hasOwn(b, 'leverage') ? b.leverage : 1;
  requireValid(Number.isInteger(leverage) && leverage >= 1 && leverage <= maxLeverageValue, 'Check leverage');
  const cap = orderCap(maxUsd, budgetUsd, leverage);
  requireValid([25, 50, 100].includes(b.ratio), 'Check ratio');
  const bid = fixed(market.bid),
    mark = fixed(market.mark),
    spot = fixed(available);
  requireValid(bid > 0n && mark > 0n && spot >= 0n, 'Check balance or quote');
  const target = (spot * BigInt(b.ratio)) / 100n,
    step = lot(b.asset);
  const reference = bid > mark ? bid : mark;
  const desired = ((target < maxSize ? target : maxSize) / step) * step;
  // Legacy notional-only strategies reject an over-limit order. An explicit
  // all-in budget permits sizing down, never exceeding the requested spot hedge.
  const affordable = cap * unit / reference / step * step;
  const budgetLimited = budgetUsd > 0n && affordable < desired;
  const size = budgetLimited ? affordable : desired;
  let price = (bid * (10000n - bps) + 9999n) / 10000n;
  if (price < floor) price = floor;
  let tick = 10n ** BigInt(2 + precision[b.asset]);
  while (tick < unit && price >= tick * 100000n) tick *= 10n;
  price = ((price + tick - 1n) / tick) * tick;
  const exposure = size * reference;
  // The sell limit after tick rounding sets the minimum. Mark is only used for the upper cap.
  const belowMinimum = size * price < minimumNotional * unit;
  const usd = (exposure + unit - 1n) / unit;
  const multiple = BigInt(leverage);
  const reason = !size
    ? (budgetLimited ? 'Budget too low for any quantity' : 'Insufficient spot quantity')
    : price > bid
      ? 'Bid below price floor'
      : exposure > cap * unit
        ? 'Order exceeds maximum'
        : belowMinimum ? 'Order at limit price below 10 USD minimum.' : null;
  return {
    size: display(size),
    price: display(price),
    exposure: display(usd),
    margin: display((usd + multiple - 1n) / multiple),
    royalty: display((usd * 500n + 999999n) / 1000000n),
    // UI has no binding venue quote. This is the strategy ceiling before
    // collateral, tier and enforceable execution-price caps can reduce it.
    royaltyCeiling: display((cap * 500n + 999999n) / 1000000n),
    orderCap: display(cap),
    budgetLimited,
    reason,
  };
}
