import {infoURL} from './v1-network.mjs';
// Read-only HyperCore testnet evidence. A Core hash does not identify an EVM request ID.
import { display, spotUnits } from '../lib/decimal.mjs';
import { limitedJSON } from '../lib/limits.mjs';
import { validAddress } from '../lib/network.mjs';

async function testnetInfo(body) {
  const response = await fetch(infoURL, {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
    redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(8000),
  });
  // A parser error may quote the response body. Do not print unrelated ledger rows.
  return limitedJSON(response).catch(() => { throw Error('Check HyperCore ledger response.'); });
}

// The two independent JSON responses may have different key ordering.
function sameRecord(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameRecord(a[k], b[k]));
}

function check(ok) {
  if (!ok) throw Error('No matching USDC transfer on both HyperCore ledgers within 24 hours.');
}

// Default perps transfers use micro-USDC. Keep all arithmetic in the token's 8-decimal units.
function usdc(value) {
  check(typeof value === 'string' && !value.startsWith('-'));
  const amount = spotUnits(value, 8);
  check(amount % 100n === 0n);
  return amount;
}

export async function checkReceipt({ owner, wallet, hash }, { now = Date.now, info = testnetInfo } = {}) {
  if (!validAddress(owner) || !validAddress(wallet) || owner.toLowerCase() === wallet.toLowerCase() ||
      typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(hash) || BigInt(hash) === 0n)
    throw Error('Check owner, wallet address and HyperCore transaction hash.');
  owner = owner.toLowerCase();
  wallet = wallet.toLowerCase();
  hash = hash.toLowerCase();
  const endTime = now(), startTime = endTime - 86_400_000;
  check(Number.isSafeInteger(endTime) && startTime > 0);
  async function find(user) {
    const ledger = await info({ type: 'userNonFundingLedgerUpdates', user, startTime, endTime });
    check(Array.isArray(ledger));
    const matches = ledger.filter(r => typeof r?.hash === 'string' && r.hash.toLowerCase() === hash);
    check(matches.length === 1);
    return matches[0];
  }
  const [record, other] = await Promise.all([find(owner), find(wallet)]);
  check(sameRecord(record, other));
  const { time, delta: d } = record;
  check(Number.isSafeInteger(time) && time >= startTime && time <= endTime);
  check(validAddress(d?.user) && validAddress(d.destination));
  const deposit = d.type === 'internalTransfer';
  const gross = usdc(deposit ? d.usdc : d.amount), fee = usdc(d.fee);
  check(gross > fee);
  if (deposit) {
    check(d.user.toLowerCase() === owner && d.destination.toLowerCase() === wallet);
    check((d.token === undefined || d.token === 'USDC') && d.sourceDex === undefined && d.destinationDex === undefined);
  } else {
    check(d.type === 'send' && d.user.toLowerCase() === wallet && d.destination.toLowerCase() === owner);
    check(d.token === 'USDC' && d.destinationDex === '' && ['', 'spot'].includes(d.sourceDex));
    check(d.usdcValue === undefined || usdc(d.usdcValue) === gross);
  }
  check(d.nativeTokenFee === undefined || usdc(d.nativeTokenFee) === 0n);
  check(d.feeToken === undefined || d.feeToken === '' || d.feeToken === 'USDC');
  return {
    direction: deposit ? 'deposit' : 'withdrawal', source: !deposit && d.sourceDex === 'spot' ? 'spot' : 'perps',
    gross: display(gross), fee: display(fee), net: display(gross - fee), hash, time,
  };
}
