import { getAddress, ZeroAddress } from 'ethers';

const maxAmountE6 = ((1n << 64n) - 1n) / 100n;

function address(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw Error('Check address.');
  const normalized = getAddress(value);
  if (normalized === ZeroAddress) throw Error('Zero address prohibited.');
  return normalized.toLowerCase();
}

// Hyperliquid's personal usdSend action. The signer determines the source account.
// https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint
// Callers must verify the factory/owner binding and Core status before preparing this action.
export function depositAction({ network, owner, wallet, amountE6, time }) {
  if (network !== 'testnet' && network !== 'mainnet') throw Error('Check network.');
  const destination = address(wallet);
  if (address(owner) === destination) throw Error('Owner and deposit account must differ.');
  if (typeof amountE6 !== 'bigint' || amountE6 <= 0n || amountE6 > maxAmountE6)
    throw Error('Check USDC deposit amount.');
  if (!Number.isSafeInteger(time) || time <= 0) throw Error('Check timestamp in milliseconds.');

  const fraction = String(amountE6 % 1_000_000n).padStart(6, '0').replace(/0+$/, '');
  return {
    type: 'usdSend',
    hyperliquidChain: network === 'testnet' ? 'Testnet' : 'Mainnet',
    signatureChainId: network === 'testnet' ? '0x3e6' : '0x3e7',
    destination,
    amount: String(amountE6 / 1_000_000n) + (fraction ? '.' + fraction : ''),
    time,
  };
}
