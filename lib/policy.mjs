// Pure translation to the eavefi contract. This module has no signer or wallet access.
import { assets, fields, maxConditions, stages, expiryAt, limitsFor, threshold, requireValid } from './blocks.mjs';
import { validAddress } from './network.mjs';
function definitions(text) {
  return text.split(',').map((item) => {
    const [type, name] = item.split(' ');
    return { type, name };
  });
}
export const publicTrigger = '0x' + '0'.repeat(40);
export const types = {
  Condition: definitions('uint8 join,uint8 asset,uint8 field,bool above,int64 value'),
  Action: definitions(
    'uint8 asset,uint8 ratio,uint64 maxSize,uint64 maxUsd,uint64 floor,uint16 slippageBps,address hedge,uint8 leverage,uint64 budgetUsd',
  ),
  Stage: definitions('Condition[] conditions,Action[] actions'),
  Strategy: definitions('address owner,address source,uint64 expiry,uint256 nonce,address initialTrigger,Stage[] stages'),
};
export const perpTypes = {
  ...types,
  Action: definitions(
    'uint8 asset,bool isBuy,uint64 size,uint64 maxUsd,uint64 limitPrice,uint16 slippageBps,address hedge,uint8 leverage,uint64 budgetUsd',
  ),
};

export function perpMessage(wire) {
  return { ...wire, stages: wire.stages.map(stage => ({
    ...stage, actions: stage.actions.map(({ ratio, maxSize, floor, ...other }) => {
      const side = BigInt(ratio);
      requireValid(side === 0n || side === 1n, 'Check order side.');
      return { ...other, isBuy: side === 1n, size: maxSize, limitPrice: floor };
    }),
  })) };
}

// The public v3 provider selectors still take the original tuple layout.
export function perpWire(message) {
  return { ...message, stages: message.stages.map(stage => ({
    ...stage, actions: stage.actions.map(({ isBuy, size, limitPrice, ...other }) => {
      requireValid(typeof isBuy === 'boolean', 'Check order side.');
      return { ...other, ratio: isBuy ? 1 : 0, maxSize: size, floor: limitPrice };
    }),
  })) };
}

export function policy(plan, c, { owner, source, hedges, now, nonce, initialTrigger = publicTrigger }, directional = false) {
  requireValid(initialTrigger === publicTrigger || validAddress(initialTrigger), 'Check trigger address.');
  const groups = stages(plan, c, { requireLimits: true, directional });
  requireValid(groups.reduce((n, g) => n + g.conditions.length, 0) <= maxConditions,
    'Contract condition limit exceeded.');
  requireValid(plan.blocks.every(b=>assets.includes(b.asset)), 'Unsupported contract asset.');
  requireValid(
    validAddress(owner) &&
      validAddress(source) &&
      Array.isArray(hedges) &&
      hedges.every(validAddress) &&
      hedges.length === groups.reduce((n, g) => n + g.actions.length, 0) &&
      new Set([source, ...hedges].map((a) => a.toLowerCase())).size === hedges.length + 1,
    'Check account',
  );
  requireValid(
    Number.isSafeInteger(now) &&
      now > 0 &&
      now < 1e11 &&
      typeof nonce === 'bigint' &&
      nonce >= 0n &&
      nonce < 2n ** 256n,
    'Check time and nonce',
  );
  let index = 0;
  return {
    owner,
    source,
    expiry: expiryAt(plan, now),
    nonce,
    initialTrigger,
    stages: groups.map((g) => ({
      conditions: g.conditions.map(({ block: b }) => ({
        join: ['if', 'and'].indexOf(b.kind),
        asset: assets.indexOf(b.asset),
        field: fields.indexOf(b.field),
        above: b.op === 'ge',
        value: threshold(b),
      })),
      actions: g.actions.map(({ block: b }) => {
        const { maxSize, maxUsd, floor, bps, budgetUsd } = limitsFor(b);
        return {
          asset: assets.indexOf(b.asset),
          ...(directional
            ? { isBuy: b.side === 'long', size: maxSize, limitPrice: floor }
            : { ratio: b.ratio, maxSize, floor }),
          maxUsd,
          slippageBps: bps,
          hedge: hedges[index++],
          leverage: b.leverage ?? 1,
          budgetUsd,
        };
      }),
    })),
  };
}

// Opt in when signing for HyperEVMRead. Other readers may expose additional fields.
export function hyperEvmPolicy(plan, c, options, directional = false) {
  requireValid(
    (c.network === 'mainnet' && c.chainId === 999) || (c.network === 'testnet' && c.chainId === 998),
    'Check HyperEVM network and chain ID.',
  );
  const strategy = policy(plan, c, options, directional);
  for (const block of plan.blocks) {
    requireValid(block.field !== 'funding', 'HyperEVM does not support funding rate conditions.');
    requireValid(
      !(c.network === 'testnet' && block.kind === 'then' && block.asset === 'BTC'),
      'BTC is only available for conditions on HyperEVM testnet.',
    );
  }
  return strategy;
}
