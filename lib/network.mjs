import { fixed, display, spotUnits } from './decimal.mjs';
import { precision, requireValid, lot, marketLeverage } from './blocks.mjs';
import { limitedJSON } from './limits.mjs';
// Pinned spot token ids, not ticker guesses. Testnet has no verified UBTC equivalent.
const spotTokens = {
  mainnet: {
    HYPE: ['HYPE', 150, '0x0d01dc56dcaaca66ad901c959b4011ec', 8],
    BTC: ['UBTC', 197, '0x8f254b963e8468305d409b33aa137c67', 10],
    ETH: ['UETH', 221, '0xe1edd30daaf5caac3fe63569e24748da', 9],
    SOL: ['USOL', 254, '0x49b67c39f5566535de22b29b0e51e685', 8],
    USDC: ['USDC', 0, '0x6d1e7cde53ba9467b783cb7c530ce054', 8],
  },
  testnet: {
    HYPE: ['HYPE', 1105, '0x7317beb7cceed72ef0b346074cc8e7ab', 8],
    ETH: ['UETH', 1242, '0xe4371d8166f362d6578725f11e0a14f3', 9],
    SOL: ['USOL', 1279, '0x57ead23624b114018cc0e49d01cc7b6b', 8],
    USDC: ['USDC', 0, '0xeb62eee3685fc4c43992febcd9e75443', 8],
  },
};
const check = (x) => requireValid(x, 'Data validation failed');
export const validAddress = (s) =>
  typeof s === 'string' && /^0x[a-fA-F0-9]{40}$/.test(s) && !/^0x0{40}$/.test(s);
export function fresh(time, now, maxAge) {
  check(Number.isSafeInteger(time) && time > 0 && now - time <= maxAge && time <= now + 1500);
}
export function marketsFrom(context, books, c, start, now) {
  const [meta, ctx] = context;
  check(
    Array.isArray(meta?.universe) &&
      Array.isArray(ctx) &&
      ctx.length === meta.universe.length &&
      books.length === c.symbols.length,
  );
  fresh(start, now, c.maxAge);
  const markets = {}, maxLeverage = {};
  for (const [j, symbol] of c.symbols.entries()) {
    const found = meta.universe.filter((m) => m.name === symbol);
    check(found.length === 1 && !found[0].isDelisted && found[0].szDecimals === precision[symbol]);
    maxLeverage[symbol] = marketLeverage(symbol, c.network, found[0].maxLeverage);
    const data = ctx[meta.universe.indexOf(found[0])],
      book = books[j];
    check(book.coin === symbol && Array.isArray(book.levels) && book.levels.length === 2);
    fresh(book.time, now, c.maxAge);
    const [bid, ask] = book.levels.map((side) => {
      check(Array.isArray(side) && side.length > 0 && side.length <= 20);
      const { px, sz } = side[0];
      check(fixed(px) > 0n && fixed(sz) > 0n && fixed(sz) % lot(symbol) === 0n);
      return px;
    });
    const funding = fixed(data.funding, 10);
    check(
      fixed(ask) > fixed(bid) &&
        fixed(data.markPx) > 0n &&
        fixed(data.prevDayPx) > 0n &&
        funding >= -10000000000n &&
        funding <= 10000000000n,
    );
    markets[symbol] = {
      mark: data.markPx,
      bid,
      ask,
      funding: display(funding),
      previous: data.prevDayPx,
      time: book.time,
    };
  }
  const time = Math.min(start, ...books.map((b) => b.time));
  return { network: c.network, time, markets, maxLeverage };
}
// Some API balances have sub-wei digits. Preserve every digit for comparison
// with L1Read. Never infer a native balance by rounding the HTTP response.
function reportedSpot(row, decimals) {
  const pair = [row.total, row.hold];
  check(pair.every(v => typeof v === 'string' && v.length <= 32 && /^(0|[1-9]\d*)(\.\d+)?$/.test(v)));
  const digits = Math.max(decimals, ...pair.map(v => v.split('.')[1]?.length ?? 0));
  const scale = 10n ** BigInt(digits - decimals);
  const [total, hold] = pair.map(v => {
    if (scale === 1n) return spotUnits(v, decimals);
    const [whole, fraction = ''] = v.split('.');
    return BigInt(whole + fraction.padEnd(digits, '0'));
  });
  check(hold <= total && total <= (2n ** 64n - 1n) * scale);
  return { total, hold, scale };
}
function spotBalance(coin, decimals, total, hold) {
  check(hold <= total);
  // Match HyperEVMRead._spot: subtract first, then floor once to eavefi's 1e8 scale.
  return { coin, available: display((total - hold) / 10n ** BigInt(decimals - 8)) };
}
export function accountFrom(results, user, c, now) {
  return parseAccount(results, user, c, now);
}
function parseAccount([meta, spot, perp, orders, subs], user, c, now, pending) {
  check(
    validAddress(user) &&
      Array.isArray(meta.tokens) &&
      Array.isArray(spot.balances) &&
      Array.isArray(perp.assetPositions) &&
      Array.isArray(orders),
  );
  fresh(perp.time, now, c.maxAge);
  check(fixed(perp.withdrawable) >= 0n && (subs === null || Array.isArray(subs)));
  const balances = {};
  for (const s of [...c.symbols, 'USDC']) {
    const binding = spotTokens[c.network][s];
    if (!binding) {
      balances[s] = null;
      continue;
    }
    const [name, id, tokenId, weiDecimals] = binding;
    const matches = meta.tokens.filter((t) => t.index === id || t.name === name);
    check(
      matches.length === 1 &&
        matches[0].name === name &&
        matches[0].index === id &&
        matches[0].tokenId === tokenId &&
        matches[0].weiDecimals === weiDecimals,
    );
    const rows = spot.balances.filter((r) => r.coin === name || r.token === id);
    check(rows.length <= 1);
    if (!rows.length) {
      balances[s] = { coin: name, available: '0' };
      continue;
    }
    const [row] = rows;
    check(row.coin === name && row.token === id);
    const { total, hold, scale } = reportedSpot(row, weiDecimals);
    if (scale === 1n) balances[s] = spotBalance(name, weiDecimals, total, hold);
    else {
      check(pending);
      pending.push({ s, name, id, weiDecimals, total, hold, scale });
    }
  }
  const subaccounts = (subs || []).map((sub) => {
    check(
      validAddress(sub.master) &&
        sub.master.toLowerCase() === user.toLowerCase() &&
        validAddress(sub.subAccountUser),
    );
    return sub.subAccountUser;
  });
  return {
    balances,
    subaccounts,
    withdrawable: perp.withdrawable,
    orders: orders.length,
    positions: perp.assetPositions.length,
    time: perp.time,
  };
}
function hex(str) {
  check(typeof str === 'string' && /^0x[0-9a-f]+$/i.test(str) && Number.isSafeInteger(Number(str)));
  return Number(str);
}
export function createNetwork(c, { request = fetch, now = Date.now } = {}) {
  async function post(url, payload, timeout = c.timeout) {
    const response = await request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(timeout),
      body: JSON.stringify(payload),
    });
    return limitedJSON(response);
  }
  const info = (payload) => post(c.info, payload);
  async function rpc(method, params = [], timeout) {
    const r = await post(c.rpc, { id: 1, jsonrpc: '2.0', method, params }, timeout);
    check(r.id === 1 && r.jsonrpc === '2.0' && !r.error);
    return r.result;
  }
  async function readHyperCoreBlock(height) {
    // HyperEVM L1Read.l1BlockNumber() takes no input and returns one ABI-encoded uint64.
    const word = await rpc('eth_call', [
      { to: '0x0000000000000000000000000000000000000809', data: '0x' }, height,
    ], Math.min(c.timeout, 1500));
    check(typeof word === 'string' && /^0x[0-9a-f]{64}$/i.test(word));
    const blockNumber = hex(word);
    check(blockNumber > 0);
    return blockNumber;
  }
  async function header() {
    const [id, block] = await Promise.all([
      rpc('eth_chainId'),
      rpc('eth_getBlockByNumber', ['latest', false]),
    ]);
    check(hex(id) === c.chainId && hex(block.number) > 0);
    const time = hex(block.timestamp) * 1000;
    fresh(time, now(), c.maxAge);
    return { number: block.number, time };
  }
  async function chain() {
    const { number, time } = await header();
    // An RPC may serve EVM headers while declining eth_call or historical state.
    const hyperCoreBlock = c.chainName === 'HyperEVM'
      ? await readHyperCoreBlock(number).catch(() => null)
      : null;
    fresh(time, now(), c.maxAge);
    return { chainId: c.chainId, height: hex(number), time, hyperCoreBlock };
  }
  async function market() {
    const start = now();
    const [ctx, ...books] = await Promise.all([
      info({ type: 'metaAndAssetCtxs' }),
      ...c.symbols.map((coin) => info({ type: 'l2Book', coin })),
    ]);
    return marketsFrom(ctx, books, c, start, now());
  }
  async function candles() {
    const endTime = now(),
      hour = 3600000;
    const entries = await Promise.all(
      c.symbols.slice(0,4).map(async (coin) => {
        try {
          const rows = await info({
            type: 'candleSnapshot',
            req: { coin, interval: '1h', startTime: endTime - 24 * hour, endTime },
          });
          check(Array.isArray(rows) && rows.length >= 3 && rows.length <= 26);
          fresh(rows.at(-1).t, endTime, 2 * hour);
          return [
            coin,
            rows.map((r, i) => {
              check(
                r.s === coin &&
                  r.i === '1h' &&
                  Number.isSafeInteger(r.t) &&
                  r.t >= endTime - 25 * hour &&
                  (!i || rows[i - 1].t < r.t) &&
                  fixed(r.c) > 0n,
              );
              return Number(r.c);
            }),
          ];
        } catch {
          return [coin, []];
        }
      }),
    );
    return { time: endTime, prices: Object.fromEntries(entries) };
  }
  async function account(user) {
    check(validAddress(user));
    const results = await Promise.all([
      info({ type: 'spotMeta' }),
      ...['spotClearinghouseState', 'clearinghouseState', 'openOrders', 'subAccounts'].map((type) =>
        info({ type, user }),
      ),
    ]);
    const pending = [];
    const account = parseAccount(results, user, c, now(), pending);
    if (!pending.length) return account;
    check(c.chainName === 'HyperEVM' && c.chainId === (c.network === 'testnet' ? 998 : 999));
    const { number, time } = await header();
    fresh(account.time, now(), c.maxAge);
    await Promise.all(pending.map(async ({ s, name, id, weiDecimals, total, hold, scale }) => {
      // L1Read.spotBalance(address,uint64) returns three ABI-encoded uint64s.
      const data = '0x' + user.slice(2).padStart(64, '0') + id.toString(16).padStart(64, '0');
      const result = await rpc('eth_call', [{ to: '0x0000000000000000000000000000000000000801', data }, number]);
      check(typeof result === 'string' && /^0x(?:0{48}[0-9a-f]{16}){3}$/i.test(result));
      const [exactTotal, exactHold] = result.slice(2).match(/.{64}/g).map(word => BigInt('0x' + word));
      // Exact API amounts must agree. Sub-wei amounts may differ by at most one native unit.
      for (const [reported, exact] of [[total, exactTotal], [hold, exactHold]]) {
        const delta = reported - exact * scale;
        check(reported % scale === 0n ? delta === 0n : delta >= -scale && delta <= scale);
      }
      account.balances[s] = spotBalance(name, weiDecimals, exactTotal, exactHold);
    }));
    fresh(time, now(), c.maxAge);
    fresh(account.time, now(), c.maxAge);
    return account;
  }
  return { chain, market, candles, account };
}
