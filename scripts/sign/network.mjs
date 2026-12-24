// Bind a single HyperEVM target at build time. The CLI defaults to mainnet.
export function network(id) {
  if (![998,999].includes(id)) throw Error('Unsupported chain');
  const test = id === 998;
  const host = test ? 'hyperliquid-testnet.xyz' : 'hyperliquid.xyz';
  return {
    id, hex: '0x' + id.toString(16), label: test ? 'testnet' : 'mainnet',
    name: test ? 'HyperEVM Testnet' : 'HyperEVM', source: test ? 'b' : 'a',
    rpc: 'https://rpc.' + host + '/evm', exchange: 'https://api.' + host + '/exchange',
  };
}

export const target = typeof __EAVE_TARGET__ === 'undefined' ? network(999) : __EAVE_TARGET__;
