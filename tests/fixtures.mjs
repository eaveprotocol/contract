export const pred = (kind = 'if', asset = 'BTC', value = '50000', field = 'mark', op = 'le') => ({
  kind,
  asset,
  value,
  field,
  op,
});
export const limits = { maxSize: '5', maxUsd: '1000000', floor: '1', slippage: '0.5' };
export const action = (asset = 'HYPE', ratio = 25, l = null) => ({ kind: 'then', asset, ratio, limits: l });
export const plan = (blocks = [pred(), action()]) => ({
  version: 1,
  network: 'testnet',
  duration: 3600,
  blocks,
});
export function frame(time = Date.now()) {
  const markets = Object.fromEntries(
    [
      ['BTC', '45000'],
      ['ETH', '1500'],
      ['HYPE', '60'],
      ['SOL', '50'],
    ].map(([s, mark]) => [
      s,
      { mark, bid: mark, ask: String(+mark + 1), previous: String(+mark - 1), funding: '0.02', time },
    ]),
  );
  return { network: 'testnet', time, markets };
}
